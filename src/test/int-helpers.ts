/**
 * Спільні хелпери інтеграційних тестів на реальних PostgreSQL, Redis і LocalStack (`docker compose up -d`).
 * Використовується окрема БД neighbor_helper_test та Redis DB 15.
 */
import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect } from 'vitest';
import { buildApp } from '../app.js';
import { sessionKey, sessionRepository } from '../modules/auth/session.repository.js';
import { encryptToBuffer, hashSessionToken } from '../shared/crypto/pii.js';
import { closePool, pool } from '../shared/database/pool.js';
import { closeRedis, redis } from '../shared/redis/client.js';
import { closeS3, s3, S3_BUCKET } from '../shared/s3/client.js';
import { recreateTestDatabase } from './test-db.js';

export const ADDRESS = "вул. Політехнічна, 14, під'їзд 2, кв. 48";
export const PHONE = '+380671234567';
export const HERE = { lat: 50.451, lng: 30.521 };

export interface TestUser {
  guid: string;
  token: string;
  tokenHash: string;
  headers: { authorization: string };
}

export let app: FastifyInstance;
const users: TestUser[] = [];
export const uploadedKeys: string[] = [];

/** Викликати на верхньому рівні тестового файлу. */
export function setupIntegration(): void {
  beforeAll(async () => {
    await recreateTestDatabase();
    app = await buildApp();
    await app.ready();
  }, 30_000);

  afterAll(async () => {
    for (const key of uploadedKeys) {
      for (const object of [key, key.replace(/^reports\//, 'disputes/')]) {
        await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: object }));
      }
    }
    for (const user of users) {
      await redis.del(
        sessionKey(user.tokenHash),
        `executor:online:${user.guid}`,
        `ratelimit:tg_link:${user.guid}`,
        `ratelimit:profile_update:${user.guid}`,
        `ratelimit:data_export:${user.guid}`,
        `ratelimit:geo_reverse:${user.guid}`,
      );
      await redis.zrem('geo:executors', user.guid);
    }
    await app.close();
    await closePool();
    await closeRedis();
    closeS3();
  });
}

export async function createUser(options: { canExecute?: boolean; isModerator?: boolean; phone?: string; phoneVerified?: boolean } = {}) {
  const { canExecute = false, isModerator = false, phone, phoneVerified = false } = options;
  const result = await pool.query<{ user_guid: string }>(
    'INSERT INTO users (can_execute, is_moderator) VALUES ($1, $2) RETURNING user_guid',
    [canExecute, isModerator],
  );
  const guid = result.rows[0]!.user_guid;
  await pool.query(
    // phone_hash лишається NULL: тестові замовники ділять один номер, а унікальний індекс NULL ігнорує
    `INSERT INTO pii_profiles (user_guid, google_sub_hash, full_name_enc, phone_enc, phone_verified)
     VALUES ($1, $2, $3, $4, $5)`,
    [guid, guid.replaceAll('-', ''), encryptToBuffer('Тест'), phone ? encryptToBuffer(phone) : null, phoneVerified],
  );
  const token = `test_${randomUUID()}`;
  const tokenHash = hashSessionToken(token);
  await sessionRepository.create(tokenHash, { userGuid: guid, canExecute, isModerator });
  const user: TestUser = { guid, token, tokenHash, headers: { authorization: `Bearer ${token}` } };
  users.push(user);
  return user;
}

export const createCustomer = () => createUser({ phone: PHONE, phoneVerified: true });
export const createExecutor = () => createUser({ canExecute: true });
export const createModerator = () => createUser({ isModerator: true });

export function post(user: TestUser, url: string, payload?: object, key: string = randomUUID()) {
  return app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: { ...user.headers, 'idempotency-key': key },
    ...(payload ? { payload } : {}),
  });
}

export const get = (user: TestUser, url: string) =>
  app.inject({ method: 'GET', url: `/api/v1${url}`, headers: user.headers });

export const orderPayload = (patch: object = {}) => ({
  category: 'DELIVERY',
  description: 'Купити воду та хліб',
  reward_amount: 15_000,
  exact_address: ADDRESS,
  approx_lat: HERE.lat,
  approx_lng: HERE.lng,
  ...patch,
});

export async function createOrder(customer: TestUser, patch: object = {}): Promise<string> {
  const res = await post(customer, '/orders', orderPayload(patch));
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

export async function inProgressOrder() {
  const customer = await createCustomer();
  const executor = await createExecutor();
  const id = await createOrder(customer);
  expect((await post(executor, `/orders/${id}/accept`)).statusCode).toBe(200);
  expect((await post(executor, `/orders/${id}/start`)).statusCode).toBe(200);
  return { customer, executor, id };
}

export async function putReport(key: string, size = 1024) {
  await s3.send(
    new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, Body: Buffer.alloc(size, 1), ContentType: 'image/jpeg' }),
  );
  uploadedKeys.push(key);
}

export const reportKey = (orderId: string) => `reports/${orderId}/${randomUUID()}.jpg`;

export async function pendingConfirmationOrder() {
  const flow = await inProgressOrder();
  const key = reportKey(flow.id);
  await putReport(key);
  expect((await post(flow.executor, `/orders/${flow.id}/complete`, { s3_key: key })).statusCode).toBe(200);
  return flow;
}

/** Імітація тайм-ауту: дедлайн переноситься в минуле. */
export async function expireDeadline(id: string, column: 'search_expires_at' | 'confirm_deadline_at') {
  await pool.query(`UPDATE orders SET ${column} = NOW() - INTERVAL '1 second' WHERE id = $1`, [id]);
}

export async function dbOrder(id: string) {
  const result = await pool.query(
    `SELECT o.status, o.executor_guid, o.closed_at, p.exact_address_enc, p.wiped_at
       FROM orders o JOIN order_pii p ON p.order_id = o.id WHERE o.id = $1`,
    [id],
  );
  return result.rows[0]!;
}

export async function auditTrail(id: string): Promise<string[]> {
  const result = await pool.query<{ to: string }>(
    `SELECT metadata->>'to' AS to FROM audit_logs WHERE order_id = $1 ORDER BY created_at, ctid`,
    [id],
  );
  return result.rows.map((r) => r.to);
}

export async function sagaSteps(id: string): Promise<Record<string, string>> {
  const result = await pool.query<{ step_type: string; status: string }>(
    'SELECT step_type, status FROM saga_steps WHERE order_id = $1',
    [id],
  );
  return Object.fromEntries(result.rows.map((r) => [r.step_type, r.status]));
}

export async function expectWiped(id: string) {
  const row = await dbOrder(id);
  expect(row.exact_address_enc).toBeNull();
  expect(row.wiped_at).toBeInstanceOf(Date);
  expect(row.closed_at).toBeInstanceOf(Date);
}

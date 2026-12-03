/**
 * Інтеграційні тести на реальних PostgreSQL, Redis і LocalStack (`docker compose up -d`).
 * Використовується окрема БД neighbor_helper_test та Redis DB 15.
 */
import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';
import { encryptToBuffer, hashSessionToken } from '../../shared/crypto/pii.js';
import { closePool, pool } from '../../shared/database/pool.js';
import { closeRedis, redis } from '../../shared/redis/client.js';
import { closeS3, s3, S3_BUCKET } from '../../shared/s3/client.js';
import { MAX_REPORT_BYTES } from '../../shared/s3/reports.repository.js';
import { recreateTestDatabase } from '../../test/test-db.js';
import { sessionKey, sessionRepository } from '../auth/session.repository.js';
import { PaymentSagaService } from '../payments/payment-saga.service.js';
import { OrdersService, ordersService } from './orders.service.js';

const ADDRESS = 'вул. Політехнічна, 14, під\'їзд 2, кв. 48';
const PHONE = '+380671234567';
const HERE = { lat: 50.451, lng: 30.521 };

interface TestUser {
  guid: string;
  tokenHash: string;
  headers: { authorization: string };
}

let app: FastifyInstance;
const users: TestUser[] = [];
const uploadedKeys: string[] = [];

async function createUser(options: { canExecute?: boolean; isModerator?: boolean; phone?: string } = {}) {
  const { canExecute = false, isModerator = false, phone } = options;
  const result = await pool.query<{ user_guid: string }>(
    'INSERT INTO users (can_execute, is_moderator) VALUES ($1, $2) RETURNING user_guid',
    [canExecute, isModerator],
  );
  const guid = result.rows[0]!.user_guid;
  await pool.query(
    'INSERT INTO pii_profiles (user_guid, google_sub_hash, full_name_enc, phone_enc) VALUES ($1, $2, $3, $4)',
    [guid, guid.replaceAll('-', ''), encryptToBuffer('Тест'), phone ? encryptToBuffer(phone) : null],
  );
  const token = `test_${randomUUID()}`;
  const tokenHash = hashSessionToken(token);
  await sessionRepository.create(tokenHash, { userGuid: guid, canExecute, isModerator });
  const user: TestUser = { guid, tokenHash, headers: { authorization: `Bearer ${token}` } };
  users.push(user);
  return user;
}

const createCustomer = () => createUser({ phone: PHONE });
const createExecutor = () => createUser({ canExecute: true });

function post(user: TestUser, url: string, payload?: object, key: string = randomUUID()) {
  return app.inject({
    method: 'POST',
    url: `/api/v1${url}`,
    headers: { ...user.headers, 'idempotency-key': key },
    ...(payload ? { payload } : {}),
  });
}

const get = (user: TestUser, url: string) => app.inject({ method: 'GET', url: `/api/v1${url}`, headers: user.headers });

const orderPayload = (patch: object = {}) => ({
  category: 'DELIVERY',
  description: 'Купити воду та хліб',
  reward_amount: 15_000,
  exact_address: ADDRESS,
  approx_lat: HERE.lat,
  approx_lng: HERE.lng,
  ...patch,
});

async function createOrder(customer: TestUser, patch: object = {}): Promise<string> {
  const res = await post(customer, '/orders', orderPayload(patch));
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

async function inProgressOrder() {
  const customer = await createCustomer();
  const executor = await createExecutor();
  const id = await createOrder(customer);
  expect((await post(executor, `/orders/${id}/accept`)).statusCode).toBe(200);
  expect((await post(executor, `/orders/${id}/start`)).statusCode).toBe(200);
  return { customer, executor, id };
}

async function putReport(key: string, size = 1024) {
  await s3.send(
    new PutObjectCommand({ Bucket: S3_BUCKET, Key: key, Body: Buffer.alloc(size, 1), ContentType: 'image/jpeg' }),
  );
  uploadedKeys.push(key);
}

const reportKey = (orderId: string) => `reports/${orderId}/${randomUUID()}.jpg`;

async function pendingConfirmationOrder() {
  const flow = await inProgressOrder();
  const key = reportKey(flow.id);
  await putReport(key);
  expect((await post(flow.executor, `/orders/${flow.id}/complete`, { s3_key: key })).statusCode).toBe(200);
  return flow;
}

async function dbOrder(id: string) {
  const result = await pool.query(
    `SELECT o.status, o.executor_guid, o.closed_at, p.exact_address_enc, p.wiped_at
       FROM orders o JOIN order_pii p ON p.order_id = o.id WHERE o.id = $1`,
    [id],
  );
  return result.rows[0]!;
}

async function auditTrail(id: string): Promise<string[]> {
  const result = await pool.query<{ to: string }>(
    `SELECT metadata->>'to' AS to FROM audit_logs WHERE order_id = $1 ORDER BY created_at, ctid`,
    [id],
  );
  return result.rows.map((r) => r.to);
}

async function sagaSteps(id: string): Promise<Record<string, string>> {
  const result = await pool.query<{ step_type: string; status: string }>(
    'SELECT step_type, status FROM saga_steps WHERE order_id = $1',
    [id],
  );
  return Object.fromEntries(result.rows.map((r) => [r.step_type, r.status]));
}

async function expectWiped(id: string) {
  const row = await dbOrder(id);
  expect(row.exact_address_enc).toBeNull();
  expect(row.wiped_at).toBeInstanceOf(Date);
  expect(row.closed_at).toBeInstanceOf(Date);
}

beforeAll(async () => {
  await recreateTestDatabase();
  app = await buildApp();
  await app.ready();
}, 30_000);

afterAll(async () => {
  for (const key of uploadedKeys) {
    await s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: key }));
  }
  for (const user of users) {
    await redis.del(sessionKey(user.tokenHash), `executor:online:${user.guid}`);
    await redis.zrem('geo:executors', user.guid);
  }
  await app.close();
  await closePool();
  await closeRedis();
  closeS3();
});

describe('Створення замовлення', () => {
  it('PENDING_PAYMENT → HOLD → SEARCHING; адреса зберігається лише зашифрованою', async () => {
    const customer = await createCustomer();
    const res = await post(customer, '/orders', orderPayload({ approx_lat: 50.4512345 }));

    expect(res.statusCode).toBe(201);
    const { id, status, search_expires_at, created_at } = res.json();
    expect(status).toBe('SEARCHING');
    const ttlMs = Date.parse(search_expires_at) - Date.parse(created_at);
    expect(ttlMs).toBeGreaterThanOrEqual(15 * 60_000);
    expect(ttlMs).toBeLessThan(15 * 60_000 + 10_000);

    const row = await dbOrder(id);
    expect(row.exact_address_enc.toString('utf8')).not.toContain('Політехнічна');
    const coords = await pool.query('SELECT approx_lat FROM orders WHERE id = $1', [id]);
    expect(coords.rows[0].approx_lat).toBe(50.451);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED' });
    expect(await auditTrail(id)).toEqual(['PENDING_PAYMENT', 'SEARCHING']);
  });

  it('повтор із тим самим ключем не створює дубліката; інші параметри — 400', async () => {
    const customer = await createCustomer();
    const key = randomUUID();
    const first = await post(customer, '/orders', orderPayload(), key);
    const second = await post(customer, '/orders', orderPayload(), key);

    expect(second.statusCode).toBe(201);
    expect(second.json()).toEqual(first.json());
    const count = await pool.query('SELECT COUNT(*)::int AS n FROM orders WHERE customer_guid = $1', [customer.guid]);
    expect(count.rows[0].n).toBe(1);

    const other = await post(customer, '/orders', orderPayload({ reward_amount: 999 }), key);
    expect(other.statusCode).toBe(400);
  });

  it('паралельні дублікати створення дають одне замовлення', async () => {
    const customer = await createCustomer();
    const key = randomUUID();
    const results = await Promise.all([1, 2, 3].map(() => post(customer, '/orders', orderPayload(), key)));

    expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201]);
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
    expect(await auditTrail(results[0]!.json().id)).toEqual(['PENDING_PAYMENT', 'SEARCHING']);
  });

  it('збій між транзакціями: повтор із тим самим ключем завершує HOLD того самого замовлення', async () => {
    const crashing = { hold: async () => Promise.reject(new Error('process crashed')) };
    const service = new OrdersService(undefined, undefined, undefined, undefined, crashing as never);
    const customer = await createCustomer();
    const key = randomUUID();
    await expect(service.create(customer.guid, key, orderPayload() as never)).rejects.toThrow('process crashed');

    const res = await post(customer, '/orders', orderPayload(), key);

    expect(res.statusCode).toBe(201);
    expect(res.json().status).toBe('SEARCHING');
    const orders = await pool.query('SELECT id FROM orders WHERE customer_guid = $1', [customer.guid]);
    expect(orders.rows).toEqual([{ id: res.json().id }]);
    expect(await sagaSteps(res.json().id)).toEqual({ HOLD: 'SUCCEEDED' });
    expect(await auditTrail(res.json().id)).toEqual(['PENDING_PAYMENT', 'SEARCHING']);
  });

  it('відмова HOLD → CANCELLED, PII затерто, 402 (і при повторі теж)', async () => {
    const decline = async () => {
      throw new Error('card declined');
    };
    const saga = new PaymentSagaService({ hold: decline, capture: decline, payout: decline, refund: decline });
    const service = new OrdersService(undefined, undefined, undefined, undefined, saga);
    const customer = await createCustomer();
    const key = randomUUID();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(service.create(customer.guid, key, orderPayload() as never)).rejects.toMatchObject({
        code: 'PAYMENT_HOLD_FAILED',
        statusCode: 402,
      });
    }

    const orders = await pool.query('SELECT id FROM orders WHERE customer_guid = $1', [customer.guid]);
    expect(orders.rows).toHaveLength(1);
    const id = orders.rows[0].id;
    expect((await dbOrder(id)).status).toBe('CANCELLED');
    await expectWiped(id);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'FAILED' });
  });
});

describe('Бронювання та race condition', () => {
  it('два одночасні accept: рівно один виконавець, інший отримує ORDER_ALREADY_TAKEN', async () => {
    const customer = await createCustomer();
    const [first, second] = [await createExecutor(), await createExecutor()];

    for (let round = 0; round < 5; round += 1) {
      const id = await createOrder(customer);
      const results = await Promise.all([post(first, `/orders/${id}/accept`), post(second, `/orders/${id}/accept`)]);

      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      const winner = results[0]!.statusCode === 200 ? first : second;
      const loser = results.find((r) => r.statusCode === 409)!;
      expect(loser.json().error.code).toBe('ORDER_ALREADY_TAKEN');
      expect((await dbOrder(id)).executor_guid).toBe(winner.guid);
      expect((await auditTrail(id)).filter((to) => to === 'ACCEPTED')).toHaveLength(1);
    }
  });

  it('повтор accept із тим самим ключем: та сама відповідь, PII не зберігаються в idempotency_keys', async () => {
    const customer = await createCustomer();
    const executor = await createExecutor();
    const id = await createOrder(customer);
    const key = randomUUID();

    const first = await post(executor, `/orders/${id}/accept`, undefined, key);
    const second = await post(executor, `/orders/${id}/accept`, undefined, key);

    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(first.json().private_details).toEqual({ exact_address: ADDRESS, customer_phone: PHONE });
    expect(await auditTrail(id)).toEqual(['PENDING_PAYMENT', 'SEARCHING', 'ACCEPTED']);

    const stored = await pool.query('SELECT response_body::text AS body FROM idempotency_keys WHERE order_id = $1', [id]);
    const dump = stored.rows.map((r) => r.body).join();
    expect(dump).not.toContain('Політехнічна');
    expect(dump).not.toContain(PHONE);

    // Після скасування повтор того самого запиту вже не розкриває PII
    await post(executor, `/orders/${id}/cancel`);
    const replay = await post(executor, `/orders/${id}/accept`, undefined, key);
    expect(replay.json().private_details).toBeNull();
  });

  it('не можна прийняти власне або прострочене доручення', async () => {
    const owner = await createExecutor();
    const own = await createOrder(owner);
    expect((await post(owner, `/orders/${own}/accept`)).statusCode).toBe(403);

    await pool.query(`UPDATE orders SET search_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [own]);
    const late = await post(await createExecutor(), `/orders/${own}/accept`);
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('INVALID_STATE_TRANSITION');
  });

  it('сесія з can_execute не допомагає, якщо в БД право вже відкликано', async () => {
    const id = await createOrder(await createCustomer());
    const executor = await createExecutor();
    await pool.query('UPDATE users SET can_execute = FALSE WHERE user_guid = $1', [executor.guid]);

    expect((await post(executor, `/orders/${id}/accept`)).statusCode).toBe(422);
  });
});

describe('Доступ до PII', () => {
  it('адресу й телефон бачить лише призначений виконавець в активних статусах', async () => {
    const customer = await createCustomer();
    const executor = await createExecutor();
    const stranger = await createExecutor();
    const id = await createOrder(customer);
    const details = async (user: TestUser) => (await get(user, `/orders/${id}`)).json().private_details;
    const visible = { exact_address: ADDRESS, customer_phone: PHONE };

    expect((await get(executor, `/orders/${id}`)).statusCode).toBe(403);
    expect(await details(customer)).toBeNull();

    await post(executor, `/orders/${id}/accept`);
    expect(await details(executor)).toEqual(visible);
    expect(await details(customer)).toBeNull();
    expect((await get(stranger, `/orders/${id}`)).statusCode).toBe(403);
    expect(JSON.stringify((await get(executor, '/orders?role=executor&status=active')).json())).not.toContain(ADDRESS);

    await post(executor, `/orders/${id}/start`);
    expect(await details(executor)).toEqual(visible);

    const key = reportKey(id);
    await putReport(key);
    await post(executor, `/orders/${id}/complete`, { s3_key: key });
    expect(await details(executor)).toEqual(visible);

    await post(customer, `/orders/${id}/confirm`);
    expect(await details(executor)).toBeNull();
  });
});

describe('Фотозвіт і HeadObject', () => {
  it('відхиляє відсутній, завеликий і чужий файл — статус лишається IN_PROGRESS', async () => {
    const { executor, id } = await inProgressOrder();
    const complete = (s3Key: string) => post(executor, `/orders/${id}/complete`, { s3_key: s3Key });

    const missing = await complete(reportKey(id));
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.details.reason).toBe('FILE_NOT_FOUND');

    const bigKey = reportKey(id);
    await putReport(bigKey, MAX_REPORT_BYTES + 1);
    expect((await complete(bigKey)).json().error.details.reason).toBe('INVALID_SIZE');

    const foreignKey = reportKey(randomUUID());
    await putReport(foreignKey);
    expect((await complete(foreignKey)).json().error.details.reason).toBe('KEY_MISMATCH');

    expect((await dbOrder(id)).status).toBe('IN_PROGRESS');
  });

  it('реальне завантаження через Presigned URL і повтор complete з офлайн-черги', async () => {
    const { customer, executor, id } = await inProgressOrder();
    const urlRes = await app.inject({
      method: 'POST',
      url: `/api/v1/orders/${id}/upload-url`,
      headers: executor.headers,
      payload: { content_type: 'image/jpeg' },
    });
    expect(urlRes.statusCode).toBe(200);
    const { upload_url, s3_key, expires_in } = urlRes.json();
    expect(expires_in).toBe(300);
    expect(s3_key).toMatch(new RegExp(`^reports/${id}/[0-9a-f-]{36}\\.jpg$`));
    expect(new URL(upload_url).searchParams.get('X-Amz-Expires')).toBe('300');
    expect(upload_url).not.toContain('x-amz-checksum');

    const upload = await fetch(upload_url, {
      method: 'PUT',
      headers: { 'content-type': 'image/jpeg' },
      body: Buffer.alloc(2048, 7),
    });
    expect(upload.status).toBe(200);
    uploadedKeys.push(s3_key);

    const key = randomUUID();
    const first = await post(executor, `/orders/${id}/complete`, { s3_key }, key);
    expect(first.statusCode).toBe(200);
    expect(first.json().status).toBe('PENDING_CONFIRMATION');
    const deadline = Date.parse(first.json().confirm_deadline_at) - Date.now();
    expect(deadline).toBeGreaterThan(2 * 3_600_000 - 60_000);

    const retry = await post(executor, `/orders/${id}/complete`, { s3_key }, key);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());
    expect((await auditTrail(id)).filter((to) => to === 'PENDING_CONFIRMATION')).toHaveLength(1);

    const photo = (await get(customer, `/orders/${id}`)).json().photo_url;
    expect((await fetch(photo)).status).toBe(200);
  });
});

describe('Завершення, скасування та затирання PII', () => {
  it('confirm → COMPLETED: PII затерто, CAPTURE і PAYOUT успішні', async () => {
    const { customer, executor, id } = await pendingConfirmationOrder();
    expect((await post(executor, `/orders/${id}/confirm`)).statusCode).toBe(403);

    const key = randomUUID();
    const res = await post(customer, `/orders/${id}/confirm`, undefined, key);
    expect(res.json()).toEqual({ id, status: 'COMPLETED' });
    expect((await post(customer, `/orders/${id}/confirm`, undefined, key)).json()).toEqual(res.json());

    await expectWiped(id);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'SUCCEEDED', PAYOUT: 'SUCCEEDED' });
    expect(await auditTrail(id)).toEqual([
      'PENDING_PAYMENT',
      'SEARCHING',
      'ACCEPTED',
      'IN_PROGRESS',
      'PENDING_CONFIRMATION',
      'COMPLETED',
    ]);
  });

  it('замовник скасовує SEARCHING: REFUND, HOLD = COMPENSATED, PII затерто', async () => {
    const customer = await createCustomer();
    const id = await createOrder(customer);

    expect((await post(customer, `/orders/${id}/cancel`)).json()).toEqual({ id, status: 'CANCELLED' });
    await expectWiped(id);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'COMPENSATED', REFUND: 'SUCCEEDED' });
    expect((await post(customer, `/orders/${id}/cancel`)).statusCode).toBe(409);
  });

  it('ACCEPTED скасовує лише виконавець; з IN_PROGRESS скасування неможливе', async () => {
    const customer = await createCustomer();
    const executor = await createExecutor();
    const id = await createOrder(customer);
    await post(executor, `/orders/${id}/accept`);

    expect((await post(customer, `/orders/${id}/cancel`)).statusCode).toBe(403);
    expect((await post(executor, `/orders/${id}/cancel`)).statusCode).toBe(200);
    await expectWiped(id);

    const active = await inProgressOrder();
    const res = await post(active.executor, `/orders/${active.id}/cancel`);
    expect(res.json().error.code).toBe('INVALID_STATE_TRANSITION');
  });
});

describe('Таймери та арбітраж', () => {
  it('тайм-аут 15 хв: спрацьовує лише після дедлайну', async () => {
    const id = await createOrder(await createCustomer());
    expect(await ordersService.expireSearch(id)).toBe(false);

    await pool.query(`UPDATE orders SET search_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [id]);
    expect(await ordersService.expireSearch(id)).toBe(true);
    expect(await ordersService.expireSearch(id)).toBe(false);

    await expectWiped(id);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'COMPENSATED', REFUND: 'SUCCEEDED' });
    const actor = await pool.query(
      `SELECT actor_guid FROM audit_logs WHERE order_id = $1 AND metadata->>'to' = 'CANCELLED'`,
      [id],
    );
    expect(actor.rows).toEqual([{ actor_guid: null }]);
  });

  it('автопідтвердження через 2 години', async () => {
    const { id } = await pendingConfirmationOrder();
    expect(await ordersService.autoConfirm(id)).toBe(false);

    await pool.query(`UPDATE orders SET confirm_deadline_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [id]);
    expect(await ordersService.autoConfirm(id)).toBe(true);

    expect((await dbOrder(id)).status).toBe('COMPLETED');
    await expectWiped(id);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'SUCCEEDED', PAYOUT: 'SUCCEEDED' });
  });

  it('спір не можна відкрити після 2-годинного вікна', async () => {
    const { customer, id } = await pendingConfirmationOrder();
    await pool.query(`UPDATE orders SET confirm_deadline_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [id]);

    await expect(ordersService.openDispute(customer.guid, id, 'Пізно')).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
  });

  it.each([
    ['PAYOUT_EXECUTOR', 'COMPLETED', { HOLD: 'SUCCEEDED', CAPTURE: 'SUCCEEDED', PAYOUT: 'SUCCEEDED' }],
    ['REFUND_CUSTOMER', 'CANCELLED', { HOLD: 'COMPENSATED', REFUND: 'SUCCEEDED' }],
  ] as const)('спір → вердикт %s → %s', async (resolution, status, steps) => {
    const { customer, executor, id } = await pendingConfirmationOrder();
    const moderator = await createUser({ isModerator: true });
    await ordersService.openDispute(customer.guid, id, 'На фото інший товар');

    // Виплата заморожена, виконавець під час спору адресу не бачить, замовник не може підтвердити
    expect((await get(executor, `/orders/${id}`)).json().private_details).toBeNull();
    expect((await post(customer, `/orders/${id}/confirm`)).statusCode).toBe(409);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED' });
    await expect(ordersService.resolveDispute(customer.guid, id, resolution)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    await ordersService.resolveDispute(moderator.guid, id, resolution);

    expect((await dbOrder(id)).status).toBe(status);
    await expectWiped(id);
    expect(await sagaSteps(id)).toEqual(steps);
  });
});

describe('Присутність виконавця та стрічка 2 км', () => {
  it('ONLINE пише geo:executors і TTL 30 с; OFFLINE прибирає', async () => {
    const executor = await createExecutor();
    const setStatus = (payload: object) =>
      app.inject({ method: 'PUT', url: '/api/v1/executor/status', headers: executor.headers, payload });

    const res = await setStatus({ status: 'ONLINE', ...HERE });
    expect(res.json()).toEqual({ status: 'ONLINE', ttl_seconds: 30 });
    const [position] = await redis.geopos('geo:executors', executor.guid);
    expect(Number(position![0])).toBeCloseTo(HERE.lng, 4);
    expect(Number(position![1])).toBeCloseTo(HERE.lat, 4);
    const ttl = await redis.ttl(`executor:online:${executor.guid}`);
    expect(ttl).toBeGreaterThan(25);
    expect(ttl).toBeLessThanOrEqual(30);

    await setStatus({ status: 'OFFLINE' });
    expect(await redis.exists(`executor:online:${executor.guid}`)).toBe(0);
    expect(await redis.zscore('geo:executors', executor.guid)).toBeNull();
  });

  it('nearby: лише SEARCHING у радіусі 2 км, без власних і без PII', async () => {
    const customer = await createCustomer();
    const executor = await createExecutor();
    // Окрема точка, щоб не перетинатися із замовленнями інших тестів
    const base = { lat: 49.84, lng: 24.03 };
    const at = (latOffset: number) => ({ approx_lat: base.lat + latOffset, approx_lng: base.lng });

    const near = await createOrder(customer, at(0.004)); // ≈ 445 м
    const edge = await createOrder(customer, at(0.017)); // ≈ 1890 м
    await createOrder(customer, at(0.019)); // ≈ 2113 м
    await createOrder(executor, at(0.001)); // власне
    const taken = await createOrder(customer, at(0.002));
    await post(await createExecutor(), `/orders/${taken}/accept`);

    const res = await get(executor, `/orders/nearby?lat=${base.lat}&lng=${base.lng}`);

    expect(res.statusCode).toBe(200);
    const { items } = res.json();
    expect(items.map((i: { id: string }) => i.id)).toEqual([near, edge]);
    expect(items[0].distance_meters).toBeGreaterThan(430);
    expect(items[0].distance_meters).toBeLessThan(460);
    expect(Object.keys(items[0]).sort()).toEqual(
      [
        'approx_lat',
        'approx_lng',
        'category',
        'description',
        'distance_meters',
        'id',
        'reward_amount',
        'search_expires_at',
      ].sort(),
    );
  });
});

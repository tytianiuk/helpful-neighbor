/** Інтеграційні тести маршрутів спорів (`docker compose up -d`). */
import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, GetBucketLifecycleConfigurationCommand } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { pool } from '../../shared/database/pool.js';
import { reportsRepository } from '../../shared/s3/reports.repository.js';
import { s3, S3_BUCKET } from '../../shared/s3/client.js';
import {
  ADDRESS,
  PHONE,
  app,
  auditTrail,
  createCustomer,
  createExecutor,
  createModerator,
  expectWiped,
  expireDeadline,
  get,
  inProgressOrder,
  pendingConfirmationOrder,
  post,
  sagaSteps,
  setupIntegration,
  type TestUser,
} from '../../test/int-helpers.js';

setupIntegration();

const REASON = 'На фото інший товар, замовлення не виконано';

const open = (user: TestUser, orderId: string, key?: string, reason = REASON) =>
  post(user, `/orders/${orderId}/dispute`, { reason }, key);

const resolve = (user: TestUser, disputeId: string, resolution: string, key?: string) =>
  post(user, `/admin/disputes/${disputeId}/resolve`, { resolution }, key);

async function disputedOrder() {
  const flow = await pendingConfirmationOrder();
  const res = await open(flow.customer, flow.id);
  expect(res.statusCode).toBe(201);
  return { ...flow, disputeId: res.json().dispute_id as string };
}

async function disputeCount(orderId: string): Promise<number> {
  const result = await pool.query('SELECT COUNT(*)::int AS n FROM disputes WHERE order_id = $1', [orderId]);
  return result.rows[0].n;
}

describe('POST /orders/:id/dispute', () => {
  it('замовник відкриває спір: 201, DISPUTED, виплата заморожена', async () => {
    const { customer, executor, id } = await pendingConfirmationOrder();
    const res = await open(customer, id);

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ dispute_id: expect.any(String), order_id: id, status: 'DISPUTED' });
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED' });
    expect((await auditTrail(id)).at(-1)).toBe('DISPUTED');
    expect((await get(executor, `/orders/${id}`)).json().private_details).toBeNull();
    expect((await post(customer, `/orders/${id}/confirm`)).statusCode).toBe(409);
  });

  it('повтор із тим самим ключем повертає ту саму відповідь; інша причина — 400', async () => {
    const { customer, id } = await pendingConfirmationOrder();
    const key = randomUUID();
    const first = await open(customer, id, key);
    const second = await open(customer, id, key);

    expect(second.statusCode).toBe(201);
    expect(second.json()).toEqual(first.json());
    expect(await disputeCount(id)).toBe(1);
    expect((await auditTrail(id)).filter((to) => to === 'DISPUTED')).toHaveLength(1);
    expect((await open(customer, id, key, 'Інша причина')).statusCode).toBe(400);
  });

  it('без Idempotency-Key або без reason — 400', async () => {
    const { customer, id } = await pendingConfirmationOrder();
    const noKey = await app.inject({
      method: 'POST',
      url: `/api/v1/orders/${id}/dispute`,
      headers: customer.headers,
      payload: { reason: REASON },
    });
    expect(noKey.statusCode).toBe(400);
    expect((await open(customer, id, undefined, '   ')).statusCode).toBe(400);
    expect(await disputeCount(id)).toBe(0);
  });

  it('виконавець і сторонній отримують 403', async () => {
    const { executor, id } = await pendingConfirmationOrder();
    expect((await open(executor, id)).statusCode).toBe(403);
    expect((await open(await createExecutor(), id)).statusCode).toBe(403);
    expect(await disputeCount(id)).toBe(0);
  });

  it('з IN_PROGRESS та після 2-годинного вікна — 409', async () => {
    const active = await inProgressOrder();
    const early = await open(active.customer, active.id);
    expect(early.statusCode).toBe(409);
    expect(early.json().error.code).toBe('INVALID_STATE_TRANSITION');

    const late = await pendingConfirmationOrder();
    await expireDeadline(late.id, 'confirm_deadline_at');
    expect((await open(late.customer, late.id)).statusCode).toBe(409);
    expect(await disputeCount(late.id)).toBe(0);
  });
});

describe('Читання спорів', () => {
  it('GET /disputes/:id — учасники та модератор, без адреси й телефону', async () => {
    const { customer, executor, id, disputeId } = await disputedOrder();

    for (const user of [customer, executor, await createModerator()]) {
      const res = await get(user, `/disputes/${disputeId}`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        dispute_id: disputeId,
        order_id: id,
        order_status: 'DISPUTED',
        opened_by_guid: customer.guid,
        moderator_guid: null,
        reason: REASON,
        resolution: null,
        resolved_at: null,
        photo_url: expect.stringContaining('X-Amz-Signature'),
      });
      expect(res.body).not.toContain(ADDRESS);
      expect(res.body).not.toContain(PHONE);
    }

    expect((await get(await createExecutor(), `/disputes/${disputeId}`)).statusCode).toBe(403);
    expect((await get(customer, `/disputes/${randomUUID()}`)).statusCode).toBe(404);
  });

  it('GET /admin/disputes — лише модератор і лише відкриті спори', async () => {
    const { customer, id, disputeId } = await disputedOrder();
    const moderator = await createModerator();
    const openIds = async () =>
      (await get(moderator, '/admin/disputes')).json().items.map((item: { dispute_id: string }) => item.dispute_id);

    expect((await get(customer, '/admin/disputes')).statusCode).toBe(403);
    const items = (await get(moderator, '/admin/disputes')).json().items;
    expect(items.find((item: { dispute_id: string }) => item.dispute_id === disputeId)).toMatchObject({
      order_id: id,
      customer_guid: customer.guid,
      reward_amount: 15_000,
      photo_url: expect.any(String),
    });

    await resolve(moderator, disputeId, 'PAYOUT_EXECUTOR');
    expect(await openIds()).not.toContain(disputeId);
  });
});

describe('POST /admin/disputes/:id/resolve', () => {
  it.each([
    ['PAYOUT_EXECUTOR', 'COMPLETED', { HOLD: 'SUCCEEDED', CAPTURE: 'SUCCEEDED', PAYOUT: 'SUCCEEDED' }],
    ['REFUND_CUSTOMER', 'CANCELLED', { HOLD: 'COMPENSATED', REFUND: 'SUCCEEDED' }],
  ] as const)('%s → %s: сага, затирання PII, аудит; повтор без дублів', async (resolution, status, steps) => {
    const { id, disputeId } = await disputedOrder();
    const moderator = await createModerator();
    const key = randomUUID();

    const res = await resolve(moderator, disputeId, resolution, key);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ dispute_id: disputeId, order_status: status, resolution });

    const replay = await resolve(moderator, disputeId, resolution, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(res.json());

    await expectWiped(id);
    expect(await sagaSteps(id)).toEqual(steps);
    expect((await auditTrail(id)).filter((to) => to === status)).toHaveLength(1);
    const audit = await pool.query(
      `SELECT actor_guid, metadata FROM audit_logs WHERE order_id = $1 AND metadata->>'to' = $2`,
      [id, status],
    );
    expect(audit.rows).toEqual([
      {
        actor_guid: moderator.guid,
        metadata: { from: 'DISPUTED', to: status, dispute_id: disputeId, resolution },
      },
    ]);
    const view = (await get(moderator, `/disputes/${disputeId}`)).json();
    expect(view).toMatchObject({ order_status: status, resolution, moderator_guid: moderator.guid });
    expect(view.resolved_at).not.toBeNull();

    // Новий ключ для вже вирішеного спору — конфлікт стану
    expect((await resolve(moderator, disputeId, resolution)).statusCode).toBe(409);
  });

  it('не модератор — 403, невідомий спір — 404, некоректний вердикт — 400', async () => {
    const { customer, executor, id, disputeId } = await disputedOrder();
    const moderator = await createModerator();

    expect((await resolve(customer, disputeId, 'REFUND_CUSTOMER')).statusCode).toBe(403);
    expect((await resolve(executor, disputeId, 'PAYOUT_EXECUTOR')).statusCode).toBe(403);
    expect((await resolve(moderator, randomUUID(), 'REFUND_CUSTOMER')).statusCode).toBe(404);
    expect((await resolve(moderator, disputeId, 'RESOLVED')).statusCode).toBe(400);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED' });
  });
});

async function photoKeys(orderId: string) {
  const result = await pool.query<{ photo_s3_key: string }>('SELECT photo_s3_key FROM orders WHERE id = $1', [orderId]);
  const original = result.rows[0]!.photo_s3_key;
  return { original, evidence: reportsRepository.evidenceKey(original) };
}

/** Імітація lifecycle: оригінал видалено. */
const expireObject = (key: string) => s3.send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: key }));

describe('Фотозвіт на час спору (nfr.md §9)', () => {
  it('lifecycle бакета не охоплює disputes/', async () => {
    const config = await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket: S3_BUCKET }));
    const prefixes = config.Rules!.map((rule) => rule.Filter?.Prefix ?? '');

    expect(prefixes).toContain('reports/');
    expect(prefixes.filter((prefix) => 'disputes/'.startsWith(prefix))).toEqual([]);
  });

  it.each(['PAYOUT_EXECUTOR', 'REFUND_CUSTOMER'])(
    'копія переживає видалення оригіналу; після %s фото знову в reports/',
    async (resolution) => {
      const { customer, id, disputeId } = await disputedOrder();
      const { original, evidence } = await photoKeys(id);
      expect(evidence).toMatch(new RegExp(`^disputes/${id}/`));
      expect(await reportsRepository.head(evidence)).toMatchObject({ size: 1024, contentType: 'image/jpeg' });

      await expireObject(original);
      for (const url of [`/disputes/${disputeId}`, `/orders/${id}`]) {
        const photoUrl: string = (await get(customer, url)).json().photo_url;
        expect(photoUrl).toContain(`/${evidence}?`);
        expect((await fetch(photoUrl)).status).toBe(200);
      }

      await resolve(await createModerator(), disputeId, resolution);
      expect(await reportsRepository.head(original)).toMatchObject({ size: 1024 });
      expect(await reportsRepository.head(evidence)).toBeNull();
      expect((await get(customer, `/disputes/${disputeId}`)).json().photo_url).toContain(`/${original}?`);
    },
  );

  it('якщо копію зробити не вдалося, спір не відкривається і запит можна повторити', async () => {
    const { customer, id } = await pendingConfirmationOrder();
    const failure = vi.spyOn(reportsRepository, 'preserveEvidence').mockRejectedValueOnce(new Error('S3 down'));
    const key = randomUUID();

    expect((await open(customer, id, key)).statusCode).toBe(500);
    expect(await disputeCount(id)).toBe(0);
    expect((await open(customer, id, key)).statusCode).toBe(201);
    failure.mockRestore();
  });

  it('чужий запит не створює копію', async () => {
    const { id } = await pendingConfirmationOrder();
    await open(await createExecutor(), id);

    expect(await reportsRepository.head((await photoKeys(id)).evidence)).toBeNull();
  });
});

describe('DELETE /me і спори', () => {
  const reasonOf = async (disputeId: string) =>
    (await pool.query('SELECT reason FROM disputes WHERE id = $1', [disputeId])).rows[0].reason;
  const deleteMe = (user: TestUser) => app.inject({ method: 'DELETE', url: '/api/v1/me', headers: user.headers });

  it.each(['customer', 'executor'] as const)(
    '%s: 409 під час відкритого спору без жодних змін; після вердикту 204 і [REDACTED]',
    async (role) => {
      const flow = await disputedOrder();
      const user = flow[role];

      const blocked = await deleteMe(user);
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().error.code).toBe('ACTIVE_DISPUTE_EXISTS');
      expect(await reasonOf(flow.disputeId)).toBe(REASON);
      expect((await get(user, '/me')).statusCode).toBe(200); // профіль і сесія на місці

      await resolve(await createModerator(), flow.disputeId, 'REFUND_CUSTOMER');

      expect((await deleteMe(user)).statusCode).toBe(204);
      expect(await reasonOf(flow.disputeId)).toBe('[REDACTED]');
      expect((await get(user, '/me')).statusCode).toBe(401);
    },
  );

  it('сторонній видаляється, чужі спори не змінюються', async () => {
    const { disputeId } = await disputedOrder();

    expect((await deleteMe(await createCustomer())).statusCode).toBe(204);
    expect(await reasonOf(disputeId)).toBe(REASON);
  });

  it('видалення чекає на незавершене відкриття спору й отримує 409', async () => {
    const { customer, executor, id } = await pendingConfirmationOrder();
    const opening = await pool.connect();
    let deletion: ReturnType<typeof deleteMe> | undefined;
    let finished = false;
    try {
      await opening.query('BEGIN');
      await opening.query(`UPDATE orders SET status = 'DISPUTED' WHERE id = $1`, [id]);
      await opening.query('INSERT INTO disputes (order_id, opened_by_guid, reason) VALUES ($1, $2, $3)', [
        id,
        customer.guid,
        REASON,
      ]);

      deletion = deleteMe(executor);
      void deletion.then(() => (finished = true));
      await new Promise((done) => setTimeout(done, 300));
      expect(finished).toBe(false);

      await opening.query('COMMIT');
    } finally {
      opening.release();
    }
    expect((await deletion).statusCode).toBe(409);
  });
});

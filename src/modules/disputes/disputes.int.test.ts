/** Інтеграційні тести маршрутів спорів (`docker compose up -d`). */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pool } from '../../shared/database/pool.js';
import {
  ADDRESS,
  PHONE,
  app,
  auditTrail,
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

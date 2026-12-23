/** /ws/v1 на реальних PostgreSQL і Redis (`docker compose up -d`). */
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createSearchTimeoutWorker } from '../../workers/search-timeout.worker.js';
import { createAutoConfirmWorker } from '../../workers/auto-confirm.worker.js';
import {
  app,
  createCustomer,
  createExecutor,
  createModerator,
  createOrder,
  createUser,
  expireDeadline,
  orderPayload,
  post,
  putReport,
  reportKey,
  setupIntegration,
  type TestUser,
} from '../../test/int-helpers.js';

setupIntegration();

interface Event {
  type: string;
  payload: { order_id: string; status: string; updated_at: string };
}

async function connect(user: TestUser) {
  const socket = await app.injectWS(`/ws/v1?token=${user.token}`);
  const events: Event[] = [];
  socket.on('message', (data: unknown) => events.push(JSON.parse(String(data))));
  const closed = new Promise<number>((resolve) => socket.on('close', (code: number) => resolve(code)));
  const statuses = (orderId: string) =>
    events.filter((e) => e.payload.order_id === orderId).map((e) => e.payload.status);
  return { socket, events, statuses, closed };
}

type Client = Awaited<ReturnType<typeof connect>>;

/** Доставка асинхронна: чекаємо, доки останнім не прийде очікуваний статус. */
const until = (client: Client, orderId: string, status: string) =>
  vi.waitFor(() => expect(client.statuses(orderId).at(-1)).toBe(status));

async function completeOrder(executor: TestUser, id: string) {
  const key = reportKey(id);
  await putReport(key);
  expect((await post(executor, `/orders/${id}/complete`, { s3_key: key })).statusCode).toBe(200);
}

describe('Автентифікація /ws/v1', () => {
  it('без токена, з чужим токеном або анонімізованим користувачем — 401', async () => {
    await expect(app.injectWS('/ws/v1')).rejects.toThrow('401');
    await expect(app.injectWS('/ws/v1?token=sec_unknown')).rejects.toThrow('401');

    const user = await createUser();
    const { pool } = await import('../../shared/database/pool.js');
    await pool.query('UPDATE users SET is_anonymized = TRUE WHERE user_guid = $1', [user.guid]);
    await expect(app.injectWS(`/ws/v1?token=${user.token}`)).rejects.toThrow('401');
  });

  it('logout і DELETE /me закривають з\'єднання (1008)', async () => {
    const leaving = await createCustomer();
    const first = await connect(leaving);
    await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: leaving.headers });
    expect(await first.closed).toBe(1008);

    const deleted = await createCustomer();
    const second = await connect(deleted);
    await app.inject({ method: 'DELETE', url: '/api/v1/me', headers: deleted.headers });
    expect(await second.closed).toBe(1008);
  });
});

describe('ORDER_STATUS_CHANGED', () => {
  it('accept → start → complete → confirm: обидва учасники, стороннім нічого, повтор без дубля', async () => {
    const customer = await createCustomer();
    const executor = await createExecutor();
    const [c, e, stranger] = [await connect(customer), await connect(executor), await connect(await createExecutor())];

    const createKey = randomUUID();
    const created = await post(customer, '/orders', orderPayload(), createKey);
    const id: string = created.json().id;
    await until(c, id, 'SEARCHING');
    await post(customer, '/orders', orderPayload(), createKey);

    const acceptKey = randomUUID();
    await post(executor, `/orders/${id}/accept`, undefined, acceptKey);
    await post(executor, `/orders/${id}/accept`, undefined, acceptKey);
    await post(executor, `/orders/${id}/start`);
    await completeOrder(executor, id);
    await post(customer, `/orders/${id}/confirm`);
    await until(c, id, 'COMPLETED');
    await until(e, id, 'COMPLETED');

    const afterAccept = ['ACCEPTED', 'IN_PROGRESS', 'PENDING_CONFIRMATION', 'COMPLETED'];
    expect(c.statuses(id)).toEqual(['SEARCHING', ...afterAccept]);
    expect(e.statuses(id)).toEqual(afterAccept);
    expect(stranger.events).toEqual([]);
    expect(c.events[0]).toEqual({
      type: 'ORDER_STATUS_CHANGED',
      payload: { order_id: id, status: 'SEARCHING', updated_at: expect.stringMatching(/^\d{4}-.*Z$/) },
    });
    for (const client of [c, e, stranger]) client.socket.terminate();
  });

  it('cancel і відкриття/вирішення спору', async () => {
    const customer = await createCustomer();
    const executor = await createExecutor();
    const c = await connect(customer);
    const e = await connect(executor);

    const cancelled = await createOrder(customer);
    await post(customer, `/orders/${cancelled}/cancel`);
    await until(c, cancelled, 'CANCELLED');

    const id = await createOrder(customer);
    await post(executor, `/orders/${id}/accept`);
    await post(executor, `/orders/${id}/start`);
    await completeOrder(executor, id);
    const dispute = await post(customer, `/orders/${id}/dispute`, { reason: 'Не виконано' });
    await until(e, id, 'DISPUTED');

    const moderator = await createModerator();
    const url = `/admin/disputes/${dispute.json().dispute_id}/resolve`;
    const key = randomUUID();
    await post(moderator, url, { resolution: 'REFUND_CUSTOMER' }, key);
    await post(moderator, url, { resolution: 'REFUND_CUSTOMER' }, key);
    await until(c, id, 'CANCELLED');
    await until(e, id, 'CANCELLED');

    expect(e.statuses(id).slice(-2)).toEqual(['DISPUTED', 'CANCELLED']);
    expect(c.statuses(id).filter((s) => s === 'CANCELLED')).toHaveLength(1);
    for (const client of [c, e]) client.socket.terminate();
  });

  it('тайм-аути воркерів теж надсилають подію', async () => {
    const customer = await createCustomer();
    const executor = await createExecutor();
    const c = await connect(customer);
    const e = await connect(executor);

    const searching = await createOrder(customer);
    await expireDeadline(searching, 'search_expires_at');
    await createSearchTimeoutWorker().runOnce();
    await until(c, searching, 'CANCELLED');

    const pending = await createOrder(customer);
    await post(executor, `/orders/${pending}/accept`);
    await post(executor, `/orders/${pending}/start`);
    await completeOrder(executor, pending);
    await expireDeadline(pending, 'confirm_deadline_at');
    await createAutoConfirmWorker().runOnce();
    await until(c, pending, 'COMPLETED');
    await until(e, pending, 'COMPLETED');

    expect(e.statuses(searching)).toEqual([]);
    for (const client of [c, e]) client.socket.terminate();
  });
});

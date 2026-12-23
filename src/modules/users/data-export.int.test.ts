/** GET /api/v1/me/export на реальних PostgreSQL і Redis (`docker compose up -d`). */
import { describe, expect, it } from 'vitest';
import { encryptToBuffer } from '../../shared/crypto/pii.js';
import { pool } from '../../shared/database/pool.js';
import { redis } from '../../shared/redis/client.js';
import {
  ADDRESS,
  app,
  createExecutor,
  createOrder,
  createUser,
  get,
  PHONE,
  post,
  putReport,
  reportKey,
  setupIntegration,
  type TestUser,
} from '../../test/int-helpers.js';
import { dataExportRateKey } from './rate-limit.repository.js';

setupIntegration();

const CUSTOMER_NAME = 'Олена Замовник';
const CUSTOMER_HOME = 'м. Київ, вул. Домашня, 7';
const EXECUTOR_NAME = 'Петро Виконавець';
const EXECUTOR_PHONE = '+380931112233';
const DESCRIPTION = 'Купити воду, домофон 48';

async function setProfile(user: TestUser, name: string, home: string | null = null) {
  await pool.query('UPDATE pii_profiles SET full_name_enc = $2, home_address_enc = $3 WHERE user_guid = $1', [
    user.guid,
    encryptToBuffer(name),
    home ? encryptToBuffer(home) : null,
  ]);
}

/** Одне завершене замовлення (HOLD → CAPTURE → PAYOUT) та одне ще в пошуку. */
async function scenario() {
  const customer = await createUser({ phone: PHONE, phoneVerified: true });
  const executor = await createUser({ canExecute: true, phone: EXECUTOR_PHONE });
  await setProfile(customer, CUSTOMER_NAME, CUSTOMER_HOME);
  await setProfile(executor, EXECUTOR_NAME);

  const done = await createOrder(customer, { description: DESCRIPTION });
  await post(executor, `/orders/${done}/accept`);
  await post(executor, `/orders/${done}/start`);
  const key = reportKey(done);
  await putReport(key);
  expect((await post(executor, `/orders/${done}/complete`, { s3_key: key })).statusCode).toBe(200);
  expect((await post(customer, `/orders/${done}/confirm`)).statusCode).toBe(200);
  const searching = await createOrder(customer);

  return { customer, executor, done, searching };
}

const stepTypes = (order: { payment_steps: { step_type: string }[] }) => order.payment_steps.map((s) => s.step_type);

describe('GET /api/v1/me/export', () => {
  it('401 без session_token', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/me/export' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHORIZED');
  });

  it('замовник: власний профіль, свої замовлення з адресою та кроками саги', async () => {
    const { customer, executor, done, searching } = await scenario();

    const res = await get(customer, '/me/export');

    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const data = res.json();
    expect(Date.parse(data.exported_at)).not.toBeNaN();
    expect(data.profile).toMatchObject({
      user_guid: customer.guid,
      full_name: CUSTOMER_NAME,
      phone: PHONE,
      home_address: CUSTOMER_HOME,
    });
    expect(data.orders_as_executor).toEqual([]);
    expect(data.orders_as_customer.map((o: { id: string }) => o.id)).toEqual([done, searching]);

    const [completed, active] = data.orders_as_customer;
    expect(completed).toMatchObject({ status: 'COMPLETED', reward_amount: 15_000, exact_address: null });
    expect(stepTypes(completed)).toEqual(['HOLD', 'CAPTURE', 'PAYOUT']);
    expect(active).toMatchObject({ status: 'SEARCHING', exact_address: ADDRESS });
    expect(stepTypes(active)).toEqual(['HOLD']);

    // Жодних даних виконавця, зокрема його GUID, і жодних службових хешів
    for (const secret of [EXECUTOR_NAME, EXECUTOR_PHONE, executor.guid, '_hash', '_enc']) {
      expect(res.body).not.toContain(secret);
    }
  });

  it('виконавець: власний профіль і виплати без PII та тексту замовника', async () => {
    const { customer, executor, done } = await scenario();

    const res = await get(executor, '/me/export');

    expect(res.statusCode).toBe(200);
    const data = res.json();
    expect(data.profile).toMatchObject({ full_name: EXECUTOR_NAME, phone: EXECUTOR_PHONE, home_address: null });
    expect(data.orders_as_customer).toEqual([]);
    expect(data.orders_as_executor).toHaveLength(1);
    const [order] = data.orders_as_executor;
    expect(Object.keys(order).sort()).toEqual(
      ['category', 'closed_at', 'created_at', 'id', 'payment_steps', 'reward_amount', 'status'].sort(),
    );
    expect(order.id).toBe(done);
    expect(stepTypes(order)).toEqual(['PAYOUT']);
    for (const secret of [CUSTOMER_NAME, CUSTOMER_HOME, PHONE, ADDRESS, DESCRIPTION, customer.guid]) {
      expect(res.body).not.toContain(secret);
    }
  });

  it('адреса активного замовлення не потрапляє в експорт виконавця', async () => {
    const customer = await createUser({ phone: PHONE, phoneVerified: true });
    const executor = await createExecutor();
    const id = await createOrder(customer);
    await post(executor, `/orders/${id}/accept`);

    const res = await get(executor, '/me/export');

    expect(res.json().orders_as_executor).toHaveLength(1);
    expect(res.body).not.toContain(ADDRESS);
    expect(res.body).not.toContain(PHONE);
  });

  it('спори: власна причина — автору, іншій стороні null; без чужих GUID та модератора', async () => {
    const customer = await createUser({ phone: PHONE, phoneVerified: true });
    const executor = await createUser({ canExecute: true, phone: EXECUTOR_PHONE });
    const moderator = await createUser({ isModerator: true });
    const reason = 'Олена: товар не той, мій номер у домофоні';
    const id = await createOrder(customer);
    await post(executor, `/orders/${id}/accept`);
    await post(executor, `/orders/${id}/start`);
    const key = reportKey(id);
    await putReport(key);
    await post(executor, `/orders/${id}/complete`, { s3_key: key });
    const disputeId = (await post(customer, `/orders/${id}/dispute`, { reason })).json().dispute_id;
    await post(moderator, `/admin/disputes/${disputeId}/resolve`, { resolution: 'REFUND_CUSTOMER' });

    const mine = await get(customer, '/me/export');
    const theirs = await get(executor, '/me/export');

    const expected = {
      dispute_id: disputeId,
      order_id: id,
      reason,
      resolution: 'REFUND_CUSTOMER',
      created_at: expect.any(String),
      resolved_at: expect.any(String),
    };
    expect(mine.json().disputes).toEqual([expected]);
    expect(theirs.json().disputes).toEqual([{ ...expected, reason: null }]);
    expect(theirs.body).not.toContain(reason);
    for (const [body, other] of [
      [mine.body, executor.guid],
      [theirs.body, customer.guid],
    ] as const) {
      expect(body).not.toContain(other);
      expect(body).not.toContain(moderator.guid);
    }
    // Сторонній чужих спорів не бачить
    expect((await get(await createUser(), '/me/export')).json().disputes).toEqual([]);
  });

  it('кожен експорт фіксується в audit_logs без PII', async () => {
    const user = await createUser({ phone: PHONE });
    await get(user, '/me/export');

    const audit = await pool.query('SELECT order_id, action, metadata FROM audit_logs WHERE actor_guid = $1', [
      user.guid,
    ]);
    expect(audit.rows).toEqual([{ order_id: null, action: 'PERSONAL_DATA_EXPORTED', metadata: {} }]);
  });

  it('6-й запит за 10 хв → 429 RATE_LIMITED із retry_after; інші користувачі не обмежені', async () => {
    const user = await createUser();
    for (let i = 0; i < 5; i += 1) {
      expect((await get(user, '/me/export')).statusCode).toBe(200);
    }

    const blocked = await get(user, '/me/export');

    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    const { retry_after: retryAfter } = blocked.json().error.details;
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(600);
    expect(await redis.ttl(dataExportRateKey(user.guid))).toBeGreaterThan(0);
    const audit = await pool.query('SELECT 1 FROM audit_logs WHERE actor_guid = $1', [user.guid]);
    expect(audit.rowCount).toBe(5);
    expect((await get(await createUser(), '/me/export')).statusCode).toBe(200);
  });

  it('після DELETE /me сесія з іншого пристрою отримує 401', async () => {
    const user = await createUser();
    await pool.query('UPDATE users SET is_anonymized = TRUE WHERE user_guid = $1', [user.guid]);

    expect((await get(user, '/me/export')).statusCode).toBe(401);
  });
});

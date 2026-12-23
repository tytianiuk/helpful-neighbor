/** Прохід воркерів на реальній БД: runOnce() без таймерів (`docker compose up -d`). */
import { describe, expect, it } from 'vitest';
import { pool } from '../shared/database/pool.js';
import {
  auditTrail,
  createCustomer,
  createOrder,
  dbOrder,
  expectWiped,
  expireDeadline,
  pendingConfirmationOrder,
  post,
  sagaSteps,
  setupIntegration,
} from '../test/int-helpers.js';
import { createAutoConfirmWorker } from './auto-confirm.worker.js';
import { createSearchTimeoutWorker } from './search-timeout.worker.js';

setupIntegration();

async function systemActor(orderId: string, to: string) {
  const result = await pool.query(`SELECT actor_guid FROM audit_logs WHERE order_id = $1 AND metadata->>'to' = $2`, [
    orderId,
    to,
  ]);
  return result.rows;
}

describe('SearchTimeoutWorker', () => {
  it('скасовує лише прострочені SEARCHING: REFUND, затирання PII, системний аудит', async () => {
    const customer = await createCustomer();
    const expired = [await createOrder(customer), await createOrder(customer)];
    const fresh = await createOrder(customer);
    for (const id of expired) await expireDeadline(id, 'search_expires_at');

    const worker = createSearchTimeoutWorker();
    expect(await worker.runOnce()).toBe(2);
    expect(await worker.runOnce()).toBe(0);

    for (const id of expired) {
      expect((await dbOrder(id)).status).toBe('CANCELLED');
      await expectWiped(id);
      expect(await sagaSteps(id)).toEqual({ HOLD: 'COMPENSATED', REFUND: 'SUCCEEDED' });
      expect(await systemActor(id, 'CANCELLED')).toEqual([{ actor_guid: null }]);
    }
    expect((await dbOrder(fresh)).status).toBe('SEARCHING');
    expect((await dbOrder(fresh)).exact_address_enc).not.toBeNull();
  });
});

describe('AutoConfirmWorker', () => {
  it('завершує лише прострочені: CAPTURE → PAYOUT, затирання PII, системний аудит', async () => {
    const expired = await pendingConfirmationOrder();
    const fresh = await pendingConfirmationOrder();
    await expireDeadline(expired.id, 'confirm_deadline_at');

    const worker = createAutoConfirmWorker();
    expect(await worker.runOnce()).toBe(1);
    expect(await worker.runOnce()).toBe(0);

    expect((await dbOrder(expired.id)).status).toBe('COMPLETED');
    await expectWiped(expired.id);
    expect(await sagaSteps(expired.id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'SUCCEEDED', PAYOUT: 'SUCCEEDED' });
    expect(await systemActor(expired.id, 'COMPLETED')).toEqual([{ actor_guid: null }]);
    expect((await dbOrder(fresh.id)).status).toBe('PENDING_CONFIRMATION');
  });

  it('не чіпає замовлення зі спором, навіть після дедлайну', async () => {
    const { customer, id } = await pendingConfirmationOrder();
    expect((await post(customer, `/orders/${id}/dispute`, { reason: 'Не виконано' })).statusCode).toBe(201);
    await expireDeadline(id, 'confirm_deadline_at');

    expect(await createAutoConfirmWorker().runOnce()).toBe(0);
    expect((await dbOrder(id)).status).toBe('DISPUTED');
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED' });
    expect((await auditTrail(id)).at(-1)).toBe('DISPUTED');
  });
});

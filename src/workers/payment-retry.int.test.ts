/** queue:payment_retries і PaymentRetryWorker на реальних PostgreSQL і Redis (`docker compose up -d`). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { paymentGateway } from '../modules/payments/payment-gateway.js';
import { PAYMENT_RETRY_QUEUE, PaymentRetryQueue, RETRY_DELAYS_MS } from '../modules/payments/payment-retry.queue.js';
import { PaymentSagaService } from '../modules/payments/payment-saga.service.js';
import { sagaStepsRepository } from '../modules/payments/saga-steps.repository.js';
import { pool } from '../shared/database/pool.js';
import { redis } from '../shared/redis/client.js';
import { expireDeadline, pendingConfirmationOrder, sagaSteps, setupIntegration } from '../test/int-helpers.js';
import { createAutoConfirmWorker } from './auto-confirm.worker.js';
import { PaymentRetryWorker } from './payment-retry.worker.js';

setupIntegration();

/** Керований годинник замість очікування 5 с … 12 год. */
let clock = 0;
const now = () => clock;
const queue = new PaymentRetryQueue(now);
const gateway = { hold: vi.fn(), capture: vi.fn(), payout: vi.fn(), refund: vi.fn() };
const saga = new PaymentSagaService(gateway, sagaStepsRepository, queue);
const worker = new PaymentRetryWorker(queue, saga, now);

beforeEach(async () => {
  clock = Date.now();
  vi.resetAllMocks();
  for (const call of Object.values(gateway)) call.mockResolvedValue({ gatewayTxId: 'tx_retry' });
  await redis.del(PAYMENT_RETRY_QUEUE);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await redis.del(PAYMENT_RETRY_QUEUE);
});

/** AutoConfirmWorker завершує замовлення, а шлюз відхиляє CAPTURE. */
async function failedCapture() {
  const { id } = await pendingConfirmationOrder();
  await expireDeadline(id, 'confirm_deadline_at');
  vi.spyOn(paymentGateway, 'capture').mockRejectedValueOnce(new Error('503'));
  expect(await createAutoConfirmWorker().runOnce()).toBe(1);
  return id;
}

const queued = async () => (await redis.lrange(PAYMENT_RETRY_QUEUE, 0, -1)).map((item) => JSON.parse(item));

/** Перемотує час за максимальну затримку й обробляє одну задачу. */
async function nextAttempt() {
  clock += Math.max(...RETRY_DELAYS_MS) + 1;
  return worker.processNext();
}

async function retryAudit(orderId: string) {
  const result = await pool.query<{ action: string }>(
    `SELECT action FROM audit_logs WHERE order_id = $1 AND action LIKE 'PAYMENT_RETRY_%' ORDER BY created_at, ctid`,
    [orderId],
  );
  return result.rows.map((row) => row.action);
}

describe('PaymentRetryWorker', () => {
  it('невдалий CAPTURE з AutoConfirm потрапляє в чергу; повтор виконує CAPTURE → PAYOUT', async () => {
    const id = await failedCapture();
    const capture = (await sagaStepsRepository.find(id, 'CAPTURE'))!;
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'PENDING' });
    expect(await queued()).toEqual([{ saga_step_id: capture.id, attempt: 1, not_before: expect.any(Number) }]);

    expect(await worker.processNext()).toBe('deferred'); // 5 с ще не минули
    expect(gateway.capture).not.toHaveBeenCalled();

    expect(await nextAttempt()).toBe('processed');
    const ref = { orderId: id, holdTxId: `mock_${id}:HOLD` };
    expect(gateway.capture).toHaveBeenCalledWith(15_000, `${id}:CAPTURE`, ref);
    expect(gateway.payout).toHaveBeenCalledWith(15_000, `${id}:PAYOUT`, ref);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'SUCCEEDED', PAYOUT: 'SUCCEEDED' });
    expect(await retryAudit(id)).toEqual(['PAYMENT_RETRY_SUCCEEDED']);
    expect(await queued()).toEqual([]);
  });

  it('збій PAYOUT після повторного CAPTURE стає окремою задачею', async () => {
    const id = await failedCapture();
    gateway.payout.mockRejectedValueOnce(new Error('503'));

    await nextAttempt();
    const payout = (await sagaStepsRepository.find(id, 'PAYOUT'))!;
    expect(await queued()).toEqual([expect.objectContaining({ saga_step_id: payout.id, attempt: 1 })]);

    await nextAttempt();
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'SUCCEEDED', PAYOUT: 'SUCCEEDED' });
    expect(gateway.capture).toHaveBeenCalledTimes(1);
  });

  it('після 9 невдалих повторів крок FAILED, черга порожня, PAYOUT не виконується', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = await failedCapture();
    gateway.capture.mockRejectedValue(new Error('503'));

    for (const attempt of [2, 3, 4, 5, 6, 7, 8, 9]) {
      await nextAttempt();
      expect(await queued()).toEqual([expect.objectContaining({ attempt })]);
    }
    await nextAttempt();

    expect(gateway.capture).toHaveBeenCalledTimes(9);
    expect(gateway.payout).not.toHaveBeenCalled();
    expect(await queued()).toEqual([]);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'FAILED' });
    expect(await retryAudit(id)).toEqual(['PAYMENT_RETRY_EXHAUSTED']);
  });

  it('з мілісекундним графіком фоновий воркер проходить усі 9 повторів сам', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const id = await failedCapture();
    const capture = (await sagaStepsRepository.find(id, 'CAPTURE'))!;
    await redis.del(PAYMENT_RETRY_QUEUE);
    gateway.capture.mockRejectedValue(new Error('503'));

    const fast = new PaymentRetryQueue(Date.now, RETRY_DELAYS_MS.map(() => 5));
    const background = new PaymentRetryWorker(
      fast,
      new PaymentSagaService(gateway, sagaStepsRepository, fast),
      Date.now,
      5,
    );
    await fast.push(capture.id);
    background.start();
    await vi.waitFor(async () => expect((await sagaSteps(id)).CAPTURE).toBe('FAILED'), { timeout: 4_000 });
    await background.stop();

    expect(gateway.capture).toHaveBeenCalledTimes(9);
    expect(await retryAudit(id)).toEqual(['PAYMENT_RETRY_EXHAUSTED']);
    expect(await queued()).toEqual([]);
  });

  it('збій БД під час повтору не губить задачу й не витрачає спробу', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await failedCapture();
    vi.spyOn(sagaStepsRepository, 'findById').mockRejectedValueOnce(new Error('db down'));

    await nextAttempt();
    expect(await queued()).toEqual([expect.objectContaining({ attempt: 1, not_before: clock + 5_000 })]);
  });

  it('start() вичитує чергу у фоні, stop() коректно завершує цикл', async () => {
    const retry = vi.fn().mockResolvedValue(undefined);
    const background = new PaymentRetryWorker(queue, { retry }, now);
    await queue.requeue({ saga_step_id: 'later', attempt: 1, not_before: clock + 60_000 });
    await queue.requeue({ saga_step_id: 'due', attempt: 2, not_before: 0 });

    background.start();
    await vi.waitFor(() => expect(retry).toHaveBeenCalledWith('due', 2), { timeout: 4_000 });
    await background.stop();

    expect(retry).toHaveBeenCalledTimes(1);
    expect(await queued()).toEqual([expect.objectContaining({ saga_step_id: 'later' })]);
    await background.stop(); // повторна зупинка безпечна
  });
});

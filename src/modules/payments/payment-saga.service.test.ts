import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/database/pool.js', () => ({
  pool: {},
  withTransaction: async (fn: (client: unknown) => unknown) => fn({}),
}));
vi.mock('../../shared/redis/client.js', () => ({ redis: { lpush: vi.fn() } }));

import { redis } from '../../shared/redis/client.js';
import { PAYMENT_RETRY_QUEUE, PaymentRetryQueue } from './payment-retry.queue.js';
import { PaymentSagaService } from './payment-saga.service.js';
import type { SagaStepRow, SagaStepType } from './saga-steps.repository.js';

const ORDER = 'order-1';

function step(type: SagaStepType, status: SagaStepRow['status'] = 'PENDING'): SagaStepRow {
  return {
    id: `step-${type}`,
    order_id: ORDER,
    step_type: type,
    status,
    amount: 15_000,
    idempotency_key: `${ORDER}:${type}`,
  };
}

describe('PaymentSagaService', () => {
  const gateway = { hold: vi.fn(), capture: vi.fn(), payout: vi.fn(), refund: vi.fn() };
  let rows: Partial<Record<SagaStepType, SagaStepRow>>;
  const steps = {
    find: vi.fn(async (_orderId: string, type: SagaStepType) => rows[type] ?? null),
    insertPending: vi.fn(async (_orderId: string, type: SagaStepType) => (rows[type] = step(type))),
    markSucceeded: vi.fn(),
    markFailed: vi.fn(),
    recordError: vi.fn(),
    compensateHold: vi.fn(),
  };
  const queue = { push: vi.fn() };
  let saga: PaymentSagaService;

  beforeEach(() => {
    vi.clearAllMocks();
    rows = {};
    for (const call of Object.values(gateway)) call.mockResolvedValue({ gatewayTxId: 'tx' });
    saga = new PaymentSagaService(gateway, steps as never, queue as never, 50);
  });

  describe('HOLD', () => {
    it('успіх: передає суму та детермінований ключ', async () => {
      await expect(saga.hold(step('HOLD'))).resolves.toEqual({ ok: true, gatewayTxId: 'tx' });
      expect(gateway.hold).toHaveBeenCalledWith(15_000, `${ORDER}:HOLD`);
    });

    it('відмова шлюзу повертається як результат', async () => {
      gateway.hold.mockRejectedValue(new Error('insufficient funds'));
      await expect(saga.hold(step('HOLD'))).resolves.toEqual({ ok: false, error: 'insufficient funds' });
    });

    it('тайм-аут шлюзу вважається відмовою', async () => {
      gateway.hold.mockReturnValue(new Promise(() => undefined));
      await expect(saga.hold(step('HOLD'))).resolves.toMatchObject({ ok: false });
    });
  });

  describe('CAPTURE → PAYOUT', () => {
    beforeEach(() => {
      rows.CAPTURE = step('CAPTURE');
    });

    it('успіх обох кроків', async () => {
      await saga.settleCompletion(ORDER);

      expect(gateway.capture).toHaveBeenCalledWith(15_000, `${ORDER}:CAPTURE`);
      expect(gateway.payout).toHaveBeenCalledWith(15_000, `${ORDER}:PAYOUT`);
      expect(steps.markSucceeded).toHaveBeenCalledTimes(2);
      expect(queue.push).not.toHaveBeenCalled();
    });

    it('PAYOUT-крок створюється до мережевого виклику', async () => {
      await saga.settleCompletion(ORDER);
      expect(steps.insertPending.mock.invocationCallOrder[0]!).toBeLessThan(gateway.payout.mock.invocationCallOrder[0]!);
    });

    it('збій CAPTURE: PAYOUT не виконується', async () => {
      gateway.capture.mockRejectedValue(new Error('503'));
      await saga.settleCompletion(ORDER);

      expect(gateway.payout).not.toHaveBeenCalled();
      expect(steps.recordError).toHaveBeenCalledWith('step-CAPTURE', '503');
      expect(steps.markSucceeded).not.toHaveBeenCalled();
    });

    it('збій PAYOUT: задача потрапляє в чергу повторів', async () => {
      gateway.payout.mockRejectedValue(new Error('503'));
      await saga.settleCompletion(ORDER);

      expect(queue.push).toHaveBeenCalledWith('step-PAYOUT');
      expect(steps.markSucceeded).toHaveBeenCalledTimes(1);
    });
  });

  describe('REFUND', () => {
    beforeEach(() => {
      rows.REFUND = step('REFUND');
    });

    it('успіх: REFUND = SUCCEEDED, HOLD = COMPENSATED', async () => {
      await saga.settleRefund(ORDER);

      expect(gateway.refund).toHaveBeenCalledWith(15_000, `${ORDER}:REFUND`);
      expect(steps.markSucceeded).toHaveBeenCalledWith('step-REFUND', 'tx', expect.anything());
      expect(steps.compensateHold).toHaveBeenCalledWith(ORDER, expect.anything());
    });

    it('збій: черга повторів, HOLD не змінюється', async () => {
      gateway.refund.mockRejectedValue(new Error('503'));
      await saga.settleRefund(ORDER);

      expect(queue.push).toHaveBeenCalledWith('step-REFUND');
      expect(steps.compensateHold).not.toHaveBeenCalled();
    });

    it('помилка самої черги не прокидається назовні', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      gateway.refund.mockRejectedValue(new Error('503'));
      queue.push.mockRejectedValueOnce(new Error('redis down'));

      await expect(saga.settleRefund(ORDER)).resolves.toBeUndefined();
      log.mockRestore();
    });
  });

  it('PaymentRetryQueue: LPUSH queue:payment_retries', async () => {
    await new PaymentRetryQueue().push('step-1');
    expect(redis.lpush).toHaveBeenCalledWith(PAYMENT_RETRY_QUEUE, JSON.stringify({ saga_step_id: 'step-1' }));
    expect(PAYMENT_RETRY_QUEUE).toBe('queue:payment_retries');
  });
});

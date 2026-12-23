import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/database/pool.js', () => ({
  pool: {},
  withTransaction: async (fn: (client: unknown) => unknown) => fn({}),
}));
vi.mock('../../shared/redis/client.js', () => ({ redis: { lpush: vi.fn() }, createRedisConnection: vi.fn() }));

import { redis } from '../../shared/redis/client.js';
import { PAYMENT_RETRY_QUEUE, PaymentRetryQueue, RETRY_DELAYS_MS } from './payment-retry.queue.js';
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
    findById: vi.fn(async (id: string) => Object.values(rows).find((row) => row.id === id) ?? null),
  };
  const audit = { insertAudit: vi.fn() };
  const queue = { push: vi.fn(), maxAttempts: RETRY_DELAYS_MS.length };
  let saga: PaymentSagaService;

  beforeEach(() => {
    vi.clearAllMocks();
    rows = {};
    for (const call of Object.values(gateway)) call.mockResolvedValue({ gatewayTxId: 'tx' });
    saga = new PaymentSagaService(gateway, steps as never, queue as never, 50, audit);
  });

  describe('HOLD', () => {
    it('успіх: передає суму та детермінований ключ', async () => {
      await expect(saga.hold(step('HOLD'))).resolves.toEqual({ ok: true, gatewayTxId: 'tx' });
      expect(gateway.hold).toHaveBeenCalledWith(15_000, `${ORDER}:HOLD`, { orderId: ORDER, holdTxId: null });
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

      expect(gateway.capture).toHaveBeenCalledWith(15_000, `${ORDER}:CAPTURE`, expect.anything());
      expect(gateway.payout).toHaveBeenCalledWith(15_000, `${ORDER}:PAYOUT`, expect.anything());
      expect(steps.markSucceeded).toHaveBeenCalledTimes(2);
      expect(queue.push).not.toHaveBeenCalled();
    });

    it('PAYOUT-крок створюється до мережевого виклику', async () => {
      await saga.settleCompletion(ORDER);
      expect(steps.insertPending.mock.invocationCallOrder[0]!).toBeLessThan(gateway.payout.mock.invocationCallOrder[0]!);
    });

    it('FAILED CAPTURE: PAYOUT не створюється', async () => {
      rows.CAPTURE = step('CAPTURE', 'FAILED');
      await saga.settleCompletion(ORDER);

      expect(steps.insertPending).not.toHaveBeenCalled();
      expect(gateway.payout).not.toHaveBeenCalled();
    });

    it('крок, уже переданий черзі, повтор запиту не виконує напряму', async () => {
      rows.CAPTURE = { ...step('CAPTURE'), error_message: '503' };
      await saga.settleCompletion(ORDER);

      expect(gateway.capture).not.toHaveBeenCalled();
      expect(queue.push).not.toHaveBeenCalled();
    });

    it('збій CAPTURE: PAYOUT не виконується', async () => {
      gateway.capture.mockRejectedValue(new Error('503'));
      await saga.settleCompletion(ORDER);

      expect(gateway.payout).not.toHaveBeenCalled();
      expect(steps.recordError).toHaveBeenCalledWith('step-CAPTURE', '503');
      expect(queue.push).toHaveBeenCalledWith('step-CAPTURE');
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

      expect(gateway.refund).toHaveBeenCalledWith(15_000, `${ORDER}:REFUND`, expect.anything());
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

  describe('retry (PaymentRetryWorker)', () => {
    beforeEach(() => {
      rows.CAPTURE = { ...step('CAPTURE'), error_message: '503' };
    });

    it('успішний CAPTURE: аудит і одразу PAYOUT з тими самими ключами', async () => {
      await saga.retry('step-CAPTURE', 1);

      expect(gateway.capture).toHaveBeenCalledWith(15_000, `${ORDER}:CAPTURE`, expect.anything());
      expect(gateway.payout).toHaveBeenCalledWith(15_000, `${ORDER}:PAYOUT`, expect.anything());
      expect(audit.insertAudit).toHaveBeenCalledWith(
        ORDER,
        null,
        'PAYMENT_RETRY_SUCCEEDED',
        { saga_step_id: 'step-CAPTURE', step_type: 'CAPTURE', attempt: 1 },
        expect.anything(),
      );
    });

    it('невдача: наступна спроба в черзі', async () => {
      gateway.capture.mockRejectedValue(new Error('503'));
      await saga.retry('step-CAPTURE', 2);

      expect(queue.push).toHaveBeenCalledWith('step-CAPTURE', 3);
      expect(steps.markFailed).not.toHaveBeenCalled();
    });

    it('остання спроба: FAILED, аудит, черга порожня, PAYOUT не виконується', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      gateway.capture.mockRejectedValue(new Error('503'));
      await saga.retry('step-CAPTURE', queue.maxAttempts);

      expect(steps.markFailed).toHaveBeenCalledWith('step-CAPTURE', '503', expect.anything());
      expect(audit.insertAudit.mock.calls[0]![2]).toBe('PAYMENT_RETRY_EXHAUSTED');
      expect(queue.push).not.toHaveBeenCalled();
      expect(gateway.payout).not.toHaveBeenCalled();
      log.mockRestore();
    });

    it('REFUND: після успіху HOLD компенсується', async () => {
      rows.REFUND = step('REFUND');
      await saga.retry('step-REFUND', 1);

      expect(steps.compensateHold).toHaveBeenCalledWith(ORDER, expect.anything());
    });

    it('невідомий або FAILED крок ігнорується', async () => {
      rows.CAPTURE = step('CAPTURE', 'FAILED');
      await saga.retry('step-CAPTURE', 1);
      await saga.retry('missing', 1);

      for (const call of Object.values(gateway)) expect(call).not.toHaveBeenCalled();
    });
  });

  describe('PaymentRetryQueue', () => {
    const pushed = () => vi.mocked(redis.lpush).mock.calls.map(([, value]) => JSON.parse(String(value)));

    it('LPUSH queue:payment_retries: 9 повторів, разом майже 24 години', async () => {
      const queueWithClock = new PaymentRetryQueue(() => 1_000);
      for (let attempt = 1; attempt <= queueWithClock.maxAttempts; attempt++) {
        await queueWithClock.push('step-1', attempt);
      }

      const delays = pushed().map((task) => task.not_before - 1_000);
      expect(delays.map((ms) => ms / 1_000)).toEqual([5, 30, 120, 600, 1_800, 3_600, 10_800, 21_600, 43_200]);
      const totalHours = delays.reduce((sum, ms) => sum + ms, 0) / 3_600_000;
      expect(totalHours).toBeGreaterThan(22);
      expect(totalHours).toBeLessThanOrEqual(24);
      expect(pushed()[0]).toEqual({ saga_step_id: 'step-1', attempt: 1, not_before: 6_000 });
      expect(PAYMENT_RETRY_QUEUE).toBe('queue:payment_retries');
    });

    it('графік конфігурується і задає ліміт спроб', async () => {
      const short = new PaymentRetryQueue(() => 0, [1, 2]);
      await short.push('step-1', 2);

      expect(short.maxAttempts).toBe(2);
      expect(pushed()).toEqual([{ saga_step_id: 'step-1', attempt: 2, not_before: 2 }]);
    });
  });
});

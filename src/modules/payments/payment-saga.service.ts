import type { PoolClient } from 'pg';
import { withTransaction } from '../../shared/database/pool.js';
import { ordersRepository, type OrdersRepository } from '../orders/orders.repository.js';
import {
  paymentGateway,
  type GatewayResult,
  type HoldState,
  type HostedCheckout,
  type PaymentGateway,
} from './payment-gateway.js';
import { PaymentRetryQueue, paymentRetryQueue } from './payment-retry.queue.js';
import { SagaStepsRepository, sagaStepsRepository, type SagaStepRow } from './saga-steps.repository.js';

export const GATEWAY_TIMEOUT_MS = 5_000;

export type GatewayOutcome =
  | { ok: true; gatewayTxId: string; pending?: GatewayResult['pending'] }
  | { ok: false; error: string };

/** Дедуплікація вебхука в тій самій транзакції, що й зміна стану; false — подію вже оброблено. */
export type Claim = (client: PoolClient) => Promise<boolean>;

/**
 * Оркестратор саги. Кроки створюються зі статусом PENDING у транзакції зміни стану,
 * а мережеві виклики виконуються тут — уже після коміту.
 */
export class PaymentSagaService {
  constructor(
    private readonly gateway: PaymentGateway = paymentGateway,
    private readonly steps: SagaStepsRepository = sagaStepsRepository,
    private readonly retries: PaymentRetryQueue = paymentRetryQueue,
    private readonly timeoutMs: number = GATEWAY_TIMEOUT_MS,
    private readonly audit: Pick<OrdersRepository, 'insertAudit'> = ordersRepository,
    private readonly checkout: HostedCheckout = paymentGateway,
  ) {}

  /** HOLD: лише виклик шлюзу; результат записує сценарій створення разом із переходом FSM. */
  hold(step: SagaStepRow, createdAt?: Date): Promise<GatewayOutcome> {
    const ref = { orderId: step.order_id, holdTxId: null, ...(createdAt ? { createdAt } : {}) };
    return this.call(() => this.gateway.hold(step.amount, step.idempotency_key, ref));
  }

  /** Стан сесії оплати. Кидає помилку, якщо шлюз недоступний. */
  holdState(sessionId: string): Promise<HoldState> {
    return this.withTimeout(this.checkout.holdState(sessionId));
  }

  expireHold(step: SagaStepRow): Promise<void> {
    return this.withTimeout(this.checkout.expireHold(step.gateway_tx_id!, `${step.idempotency_key}:expire`));
  }

  /** Вебхук про списання: джерело істини навіть для кроку, що чекає в черзі чи вже FAILED. Далі — PAYOUT. */
  async confirmCapture(orderId: string, gatewayTxId: string, claim: Claim): Promise<boolean> {
    const fresh = await withTransaction(async (client) => {
      if (!(await claim(client))) return false;
      const capture = await this.steps.find(orderId, 'CAPTURE', client);
      if (capture && (capture.status === 'PENDING' || capture.status === 'FAILED')) {
        await this.steps.markSucceeded(capture.id, gatewayTxId, client);
      }
      return true;
    });
    // Також для дубліката: якщо процес упав після коміту, PAYOUT не губиться
    await this.settleCompletion(orderId);
    return fresh;
  }

  async confirmRefund(orderId: string, gatewayTxId: string, claim: Claim): Promise<boolean> {
    return withTransaction(async (client) => {
      if (!(await claim(client))) return false;
      const refund = await this.steps.find(orderId, 'REFUND', client);
      if (refund && (refund.status === 'PENDING' || refund.status === 'FAILED')) {
        await this.steps.markSucceeded(refund.id, gatewayTxId, client);
        await this.steps.compensateHold(orderId, client);
      }
      return true;
    });
  }

  /** Повернення відхилено банком: потрібне ручне втручання. */
  async failRefund(orderId: string, claim: Claim): Promise<boolean> {
    return withTransaction(async (client) => {
      if (!(await claim(client))) return false;
      const refund = await this.steps.find(orderId, 'REFUND', client);
      if (refund && refund.status !== 'FAILED') {
        await this.steps.markRejected(refund.id, 'refund.failed', client);
        await this.audit.insertAudit(orderId, null, 'PAYMENT_REFUND_FAILED', { saga_step_id: refund.id }, client);
      }
      return true;
    });
  }

  /** CAPTURE → PAYOUT. Не кидає помилок: стан замовлення вже зафіксовано. */
  async settleCompletion(orderId: string): Promise<void> {
    await this.safely(orderId, async () => {
      const capture = await this.steps.find(orderId, 'CAPTURE');
      if (!capture) return;

      if (capture.status === 'PENDING') {
        if (capture.error_message) return; // повтор уже за PaymentRetryWorker
        const outcome = await this.send(capture);
        if (!outcome.ok) {
          await this.enqueueRetry(capture, outcome.error);
          return;
        }
        await this.steps.markSucceeded(capture.id, outcome.gatewayTxId);
      } else if (capture.status !== 'SUCCEEDED') {
        return; // PAYOUT без успішного CAPTURE не виконується
      }

      await this.payOut(capture);
    });
  }

  /** REFUND: після успіху крок HOLD стає COMPENSATED. */
  async settleRefund(orderId: string): Promise<void> {
    await this.safely(orderId, async () => {
      const refund = await this.steps.find(orderId, 'REFUND');
      if (!refund || refund.status !== 'PENDING' || refund.error_message) return;

      const outcome = await this.send(refund);
      if (!outcome.ok) {
        await this.enqueueRetry(refund, outcome.error);
        return;
      }
      await withTransaction(async (client) => {
        await this.steps.markSucceeded(refund.id, outcome.gatewayTxId, client);
        await this.steps.compensateHold(orderId, client);
      });
    });
  }

  /**
   * Повтор кроку з черги (PaymentRetryWorker) з тим самим idempotency_key.
   * Після вичерпання графіка затримок черги крок стає FAILED. Збої БД прокидаються воркеру.
   */
  async retry(stepId: string, attempt: number): Promise<void> {
    const step = await this.steps.findById(stepId);
    if (!step || step.step_type === 'HOLD') return;

    if (step.status === 'PENDING') {
      const outcome = await this.send(step);
      const meta = { saga_step_id: step.id, step_type: step.step_type, attempt };

      if (!outcome.ok) {
        if (attempt < this.retries.maxAttempts) {
          await this.retries.push(step.id, attempt + 1);
          await this.steps.recordError(step.id, outcome.error);
          return;
        }
        await withTransaction(async (client) => {
          await this.steps.markFailed(step.id, outcome.error, client);
          await this.audit.insertAudit(step.order_id, null, 'PAYMENT_RETRY_EXHAUSTED', meta, client);
        });
        console.error(`Payment Saga: ${step.idempotency_key} не виконано після ${attempt} повторів`);
        return;
      }

      await withTransaction(async (client) => {
        await this.steps.markSucceeded(step.id, outcome.gatewayTxId, client);
        if (step.step_type === 'REFUND') await this.steps.compensateHold(step.order_id, client);
        await this.audit.insertAudit(step.order_id, null, 'PAYMENT_RETRY_SUCCEEDED', meta, client);
      });
    } else if (step.status !== 'SUCCEEDED') {
      return;
    }

    if (step.step_type === 'CAPTURE') await this.payOut(step);
  }

  /** Крок PAYOUT створюється після успішного CAPTURE; наявний у черзі чи завершений не повторюється. */
  private async payOut(capture: SagaStepRow): Promise<void> {
    const payout = await withTransaction(async (client) => {
      const existing = await this.steps.find(capture.order_id, 'PAYOUT', client);
      return existing ?? this.steps.insertPending(capture.order_id, 'PAYOUT', capture.amount, client);
    });
    if (payout.status !== 'PENDING' || payout.error_message) return;

    const outcome = await this.send(payout);
    if (!outcome.ok) {
      await this.enqueueRetry(payout, outcome.error);
      return;
    }
    await this.steps.markSucceeded(payout.id, outcome.gatewayTxId);
  }

  private async send(step: SagaStepRow): Promise<GatewayOutcome> {
    const operation = { HOLD: 'hold', CAPTURE: 'capture', PAYOUT: 'payout', REFUND: 'refund' } as const;
    const hold = await this.steps.find(step.order_id, 'HOLD');
    const ref = { orderId: step.order_id, holdTxId: hold?.gateway_tx_id ?? null };
    return this.call(() => this.gateway[operation[step.step_type]](step.amount, step.idempotency_key, ref));
  }

  /** Спершу черга, потім позначка: якщо Redis недоступний, крок лишається доступним для прямого повтору. */
  private async enqueueRetry(step: SagaStepRow, error: string): Promise<void> {
    await this.retries.push(step.id);
    await this.steps.recordError(step.id, error);
  }

  private async safely(orderId: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      console.error(`Payment Saga: крок для замовлення ${orderId} не завершено:`, err);
    }
  }

  private async call(request: () => Promise<GatewayResult>): Promise<GatewayOutcome> {
    try {
      const result = await this.withTimeout(request());
      return { ok: true, gatewayTxId: result.gatewayTxId, pending: result.pending };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async withTimeout<T>(request: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Тайм-аут платіжного шлюзу')), this.timeoutMs);
      });
      return await Promise.race([request, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export const paymentSagaService = new PaymentSagaService();

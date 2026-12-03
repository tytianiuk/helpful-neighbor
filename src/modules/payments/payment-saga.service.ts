import { withTransaction } from '../../shared/database/pool.js';
import { paymentGateway, type GatewayResult, type PaymentGateway } from './payment-gateway.js';
import { PaymentRetryQueue, paymentRetryQueue } from './payment-retry.queue.js';
import { SagaStepsRepository, sagaStepsRepository, type SagaStepRow } from './saga-steps.repository.js';

export const GATEWAY_TIMEOUT_MS = 5_000;

export type GatewayOutcome = { ok: true; gatewayTxId: string } | { ok: false; error: string };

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
  ) {}

  /** HOLD: лише виклик шлюзу; результат записує сценарій створення разом із переходом FSM. */
  hold(step: SagaStepRow): Promise<GatewayOutcome> {
    return this.call(() => this.gateway.hold(step.amount, step.idempotency_key));
  }

  /** CAPTURE → PAYOUT. Не кидає помилок: стан замовлення вже зафіксовано. */
  async settleCompletion(orderId: string): Promise<void> {
    await this.safely(orderId, async () => {
      const capture = await this.steps.find(orderId, 'CAPTURE');
      if (!capture) return;

      if (capture.status === 'PENDING') {
        const outcome = await this.call(() => this.gateway.capture(capture.amount, capture.idempotency_key));
        if (!outcome.ok) {
          // Крок лишається PENDING для повтору з тим самим ключем; PAYOUT без CAPTURE не виконується.
          await this.steps.recordError(capture.id, outcome.error);
          return;
        }
        await this.steps.markSucceeded(capture.id, outcome.gatewayTxId);
      }

      const payout = await withTransaction(async (client) => {
        const existing = await this.steps.find(orderId, 'PAYOUT', client);
        return existing ?? this.steps.insertPending(orderId, 'PAYOUT', capture.amount, client);
      });
      if (payout.status !== 'PENDING') return;

      const outcome = await this.call(() => this.gateway.payout(payout.amount, payout.idempotency_key));
      if (!outcome.ok) {
        await this.enqueueRetry(payout, outcome.error);
        return;
      }
      await this.steps.markSucceeded(payout.id, outcome.gatewayTxId);
    });
  }

  /** REFUND: після успіху крок HOLD стає COMPENSATED. */
  async settleRefund(orderId: string): Promise<void> {
    await this.safely(orderId, async () => {
      const refund = await this.steps.find(orderId, 'REFUND');
      if (!refund || refund.status !== 'PENDING') return;

      const outcome = await this.call(() => this.gateway.refund(refund.amount, refund.idempotency_key));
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

  private async enqueueRetry(step: SagaStepRow, error: string): Promise<void> {
    await this.steps.recordError(step.id, error);
    await this.retries.push(step.id);
  }

  private async safely(orderId: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      console.error(`Payment Saga: крок для замовлення ${orderId} не завершено:`, err);
    }
  }

  private async call(request: () => Promise<GatewayResult>): Promise<GatewayOutcome> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Тайм-аут платіжного шлюзу')), this.timeoutMs);
      });
      const result = await Promise.race([request(), timeout]);
      return { ok: true, gatewayTxId: result.gatewayTxId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  }
}

export const paymentSagaService = new PaymentSagaService();

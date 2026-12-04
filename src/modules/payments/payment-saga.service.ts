import { withTransaction } from '../../shared/database/pool.js';
import { ordersRepository, type OrdersRepository } from '../orders/orders.repository.js';
import { paymentGateway, type GatewayResult, type PaymentGateway } from './payment-gateway.js';
import { MAX_RETRY_ATTEMPTS, PaymentRetryQueue, paymentRetryQueue } from './payment-retry.queue.js';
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
    private readonly audit: Pick<OrdersRepository, 'insertAudit'> = ordersRepository,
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
   * Після MAX_RETRY_ATTEMPTS невдач крок стає FAILED. Збої БД прокидаються воркеру.
   */
  async retry(stepId: string, attempt: number): Promise<void> {
    const step = await this.steps.findById(stepId);
    if (!step || step.step_type === 'HOLD') return;

    if (step.status === 'PENDING') {
      const outcome = await this.send(step);
      const meta = { saga_step_id: step.id, step_type: step.step_type, attempt };

      if (!outcome.ok) {
        if (attempt < MAX_RETRY_ATTEMPTS) {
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

  private send(step: SagaStepRow): Promise<GatewayOutcome> {
    const operation = { HOLD: 'hold', CAPTURE: 'capture', PAYOUT: 'payout', REFUND: 'refund' } as const;
    return this.call(() => this.gateway[operation[step.step_type]](step.amount, step.idempotency_key));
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

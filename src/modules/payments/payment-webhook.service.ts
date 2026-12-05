import { randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import { hashRequest, IdempotencyRepository, idempotencyRepository } from '../../shared/database/idempotency.repository.js';
import { AppError } from '../../shared/errors/app-error.js';
import { invalidTransition } from '../orders/order.fsm.js';
import { OrdersRepository, ordersRepository } from '../orders/orders.repository.js';
import { OrdersService, ordersService } from '../orders/orders.service.js';
import { UsersRepository, usersRepository } from '../users/users.repository.js';
import { CURRENCY, parsePaymentEvent, type PaymentEvent } from './payment-events.js';
import { paymentWebhookSecret } from './payment-gateway.js';
import { PaymentSagaService, paymentSagaService, type Claim } from './payment-saga.service.js';
import { SagaStepsRepository, sagaStepsRepository } from './saga-steps.repository.js';
import { signPayload, verifySignature } from './webhook-signature.js';

export type WebhookResult = 'PROCESSED' | 'DUPLICATE' | 'IGNORED';

/** Власник системних записів idempotency_keys (ADR_013). */
export const WEBHOOK_OWNER = '00000000-0000-0000-0000-000000000000';

/** Події платіжного шлюзу: підпис, дедуплікація та застосування до саги й FSM. */
export class PaymentWebhookService {
  constructor(
    private readonly orders: OrdersRepository = ordersRepository,
    private readonly service: OrdersService = ordersService,
    private readonly saga: PaymentSagaService = paymentSagaService,
    private readonly steps: SagaStepsRepository = sagaStepsRepository,
    private readonly idempotency: IdempotencyRepository = idempotencyRepository,
    private readonly users: UsersRepository = usersRepository,
    private readonly secret: string = paymentWebhookSecret,
    private readonly live: boolean = env.PAYMENT_GATEWAY_MODE === 'production',
  ) {}

  async handle(rawBody: Buffer, signature: string | undefined): Promise<WebhookResult> {
    if (!verifySignature(rawBody, signature, this.secret)) {
      throw new AppError('UNAUTHORIZED', 'Недійсний підпис вебхука');
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError('VALIDATION_ERROR', 'Тіло вебхука не є JSON');
    }

    const event = parsePaymentEvent(body);
    if (!event || event.livemode !== this.live) return 'IGNORED';
    const hold = await this.steps.find(event.orderId, 'HOLD');
    if (!hold) return 'IGNORED';
    const amountMismatch = event.amount !== undefined && event.amount !== hold.amount;
    if (amountMismatch || (event.currency !== undefined && event.currency !== CURRENCY)) {
      console.error(`Вебхук ${event.type}: сума чи валюта не збігаються із замовленням ${event.orderId}`);
      return 'IGNORED';
    }
    return this.apply(event);
  }

  private async apply(event: PaymentEvent): Promise<WebhookResult> {
    const claim = this.claim(event);
    switch (event.kind) {
      case 'HOLD_SUCCEEDED':
        return this.service.confirmHold(event.orderId, event.objectId, claim);
      case 'HOLD_FAILED':
        return this.service.failHold(event.orderId, event.type, claim);
      case 'CAPTURE_SUCCEEDED':
        return (await this.saga.confirmCapture(event.orderId, event.objectId, claim)) ? 'PROCESSED' : 'DUPLICATE';
      case 'REFUND_SUCCEEDED':
        // Скасований без нашого REFUND PaymentIntent — це відмова холду
        if (!(await this.steps.find(event.orderId, 'REFUND'))) {
          return this.service.failHold(event.orderId, event.type, claim);
        }
        return (await this.saga.confirmRefund(event.orderId, event.objectId, claim)) ? 'PROCESSED' : 'DUPLICATE';
      case 'REFUND_FAILED':
        return (await this.saga.failRefund(event.orderId, claim)) ? 'PROCESSED' : 'DUPLICATE';
    }
  }

  private claim(event: PaymentEvent): Claim {
    const scope = {
      userGuid: WEBHOOK_OWNER,
      key: hashRequest([event.id]),
      operation: 'PAYMENT_WEBHOOK',
      requestHash: hashRequest([event.type, event.orderId]),
    };
    // order_id не прив'язується: FK-блокування замовлення до FOR UPDATE дало б взаємне блокування двох подій
    return (client) => this.idempotency.claim(scope, client);
  }

  /** Лише mock: «сторінка оплати», що надсилає підписану подію тим самим шляхом, що й шлюз. */
  async mockPayment(userGuid: string, orderId: string, outcome: 'succeeded' | 'failed') {
    const user = await this.users.findUserById(userGuid);
    if (!user || user.is_anonymized) throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
    const order = await this.orders.findById(orderId);
    if (!order) throw new AppError('NOT_FOUND', 'Замовлення не знайдено');
    if (order.customer_guid !== userGuid) throw new AppError('FORBIDDEN', 'Недостатньо прав для цієї дії');
    if (order.status !== 'PENDING_PAYMENT') {
      throw invalidTransition(order.status, outcome === 'succeeded' ? 'SEARCHING' : 'CANCELLED');
    }

    const payload = Buffer.from(
      JSON.stringify({
        id: `evt_mock_${randomUUID()}`,
        type: outcome === 'succeeded' ? 'payment_intent.amount_capturable_updated' : 'checkout.session.expired',
        livemode: false,
        data: {
          object: {
            id: `mock_pi_${orderId}`,
            amount: order.reward_amount,
            currency: CURRENCY,
            metadata: { order_id: orderId },
          },
        },
      }),
    );
    await this.handle(payload, signPayload(payload, this.secret));
    return { id: orderId, status: (await this.orders.findById(orderId))!.status };
  }
}

export const paymentWebhookService = new PaymentWebhookService();

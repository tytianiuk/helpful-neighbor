import { randomBytes } from 'node:crypto';
import { env, type Env } from '../../config/env.js';
import { MockPaymentGateway } from './mock-payment-gateway.js';
import { StripePaymentGateway } from './stripe-payment-gateway.js';

export interface GatewayResult {
  gatewayTxId: string;
  /** Лише HOLD: кошти ще не заблоковані, замовник має оплатити. gatewayTxId — ID сесії оплати. */
  pending?: { checkoutUrl: string | null };
}

export interface PaymentRef {
  orderId: string;
  /** gateway_tx_id кроку HOLD; null для самого HOLD. */
  holdTxId: string | null;
  /** Час створення замовлення (HOLD). */
  createdAt?: Date;
}

/** Порт платіжного шлюзу. Суми — цілі копійки; idempotencyKey = `{order_id}:{step_type}`. */
export interface PaymentGateway {
  hold(amount: number, idempotencyKey: string, ref: PaymentRef): Promise<GatewayResult>;
  capture(amount: number, idempotencyKey: string, ref: PaymentRef): Promise<GatewayResult>;
  payout(amount: number, idempotencyKey: string, ref: PaymentRef): Promise<GatewayResult>;
  refund(amount: number, idempotencyKey: string, ref: PaymentRef): Promise<GatewayResult>;
}

export type HoldState =
  | { state: 'held'; gatewayTxId: string }
  | { state: 'open'; checkoutUrl: string | null }
  | { state: 'expired' };

/** Сесія оплати, на якій замовник підтверджує HOLD. */
export interface HostedCheckout {
  holdState(sessionId: string): Promise<HoldState>;
  expireHold(sessionId: string, idempotencyKey: string): Promise<void>;
}

type GatewayConfig = Pick<
  Env,
  | 'NODE_ENV'
  | 'APP_URL'
  | 'PAYMENT_GATEWAY_MODE'
  | 'PAYMENT_GATEWAY_URL'
  | 'PAYMENT_GATEWAY_SECRET'
  | 'PAYMENT_MOCK_HOLD'
  | 'PAYMENT_MOCK_FAIL'
>;

export function createPaymentGateway(config: GatewayConfig = env): PaymentGateway & HostedCheckout {
  if (config.PAYMENT_GATEWAY_MODE === 'mock') {
    // Інакше замовлення публікувалися б без фактичного блокування коштів
    if (config.NODE_ENV === 'production') {
      throw new Error('PAYMENT_GATEWAY_MODE=mock заборонений при NODE_ENV=production');
    }
    return new MockPaymentGateway({
      asyncHold: config.PAYMENT_MOCK_HOLD === 'async',
      failing: config.PAYMENT_MOCK_FAIL,
    });
  }
  return new StripePaymentGateway({
    baseUrl: config.PAYMENT_GATEWAY_URL,
    secretKey: config.PAYMENT_GATEWAY_SECRET,
    appUrl: config.APP_URL,
    live: config.PAYMENT_GATEWAY_MODE === 'production',
  });
}

export const paymentGateway = createPaymentGateway();

/** У mock без заданого секрету події підписуються й перевіряються випадковим ключем процесу. */
export const paymentWebhookSecret = env.PAYMENT_WEBHOOK_SECRET || `whsec_${randomBytes(32).toString('hex')}`;

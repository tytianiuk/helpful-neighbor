import { CURRENCY } from './payment-events.js';
import type { GatewayResult, HoldState, HostedCheckout, PaymentGateway, PaymentRef } from './payment-gateway.js';

export interface StripeGatewayOptions {
  baseUrl: string;
  secretKey: string;
  /** Origin клієнта, на який повертає Checkout. */
  appUrl: string;
  live: boolean;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

interface PaymentIntent {
  id: string;
  status: string;
}

interface CheckoutSession {
  id: string;
  url: string | null;
  status: 'open' | 'complete' | 'expired';
  payment_intent: PaymentIntent | string | null;
}

/** Версія фіксується, щоб параметри запитів не залежали від типової версії акаунта. */
export const STRIPE_API_VERSION = '2026-11-18.endive';

/** Stripe приймає expires_at не раніше ніж за 30 хв; запас — на затримку повтору. */
const SESSION_TTL_SECONDS = 35 * 60;

/**
 * Адаптер Stripe REST API (ADR_013). Дані карток вводяться лише на сторінці Stripe Checkout,
 * а в шлюз передається тільки анонімний order_id.
 */
export class StripePaymentGateway implements PaymentGateway, HostedCheckout {
  constructor(private readonly options: StripeGatewayOptions) {}

  async hold(amount: number, idempotencyKey: string, ref: PaymentRef): Promise<GatewayResult> {
    // Від часу створення замовлення, щоб повтор із тим самим ключем мав ті самі параметри
    const createdAt = Math.floor((ref.createdAt ?? new Date()).getTime() / 1_000);
    const returnUrl = `${this.options.appUrl.replace(/\/+$/, '')}/customer/orders/${ref.orderId}`;
    const session = await this.request<CheckoutSession>('POST', '/v1/checkout/sessions', {
      idempotencyKey,
      form: {
        mode: 'payment',
        'allowed_payment_method_types[0]': 'card',
        'line_items[0][quantity]': '1',
        'line_items[0][price_data][currency]': CURRENCY,
        'line_items[0][price_data][unit_amount]': String(amount),
        'line_items[0][price_data][product_data][name]': 'Винагорода за доручення',
        'payment_intent_data[capture_method]': 'manual',
        'payment_intent_data[metadata][order_id]': ref.orderId,
        'metadata[order_id]': ref.orderId,
        expires_at: String(createdAt + SESSION_TTL_SECONDS),
        success_url: `${returnUrl}?payment=success`,
        cancel_url: `${returnUrl}?payment=cancelled`,
      },
    });
    return { gatewayTxId: session.id, pending: { checkoutUrl: session.url } };
  }

  async capture(_amount: number, idempotencyKey: string, ref: PaymentRef): Promise<GatewayResult> {
    const intent = await this.intentOf(ref);
    if (intent.status === 'succeeded') return { gatewayTxId: intent.id };
    const captured = await this.request<PaymentIntent>('POST', `/v1/payment_intents/${intent.id}/capture`, {
      idempotencyKey,
    });
    return { gatewayTxId: captured.id };
  }

  /** Незахоплений холд знімається скасуванням, захоплені кошти — поверненням. */
  async refund(amount: number, idempotencyKey: string, ref: PaymentRef): Promise<GatewayResult> {
    const intent = await this.intentOf(ref);
    if (intent.status === 'canceled') return { gatewayTxId: intent.id };
    if (intent.status !== 'succeeded') {
      const canceled = await this.request<PaymentIntent>('POST', `/v1/payment_intents/${intent.id}/cancel`, {
        idempotencyKey,
      });
      return { gatewayTxId: canceled.id };
    }
    const refund = await this.request<{ id: string; status: string }>('POST', '/v1/refunds', {
      idempotencyKey,
      form: { payment_intent: intent.id, amount: String(amount), 'metadata[order_id]': ref.orderId },
    });
    if (refund.status === 'failed' || refund.status === 'canceled') {
      throw new Error(`Stripe: повернення ${refund.status}`);
    }
    return { gatewayTxId: refund.id };
  }

  /** Виплата виконавцю потребує Stripe Connect: у test mode симулюється, бойовими ключами — відмова. */
  async payout(_amount: number, idempotencyKey: string, _ref: PaymentRef): Promise<GatewayResult> {
    if (this.options.live) {
      throw new Error('PAYOUT не підтримується в production: потрібен Stripe Connect (ADR_013)');
    }
    return { gatewayTxId: `sim_po_${idempotencyKey}` };
  }

  async holdState(sessionId: string): Promise<HoldState> {
    const session = await this.request<CheckoutSession>(
      'GET',
      `/v1/checkout/sessions/${encodeURIComponent(sessionId)}?expand[]=payment_intent`,
    );
    if (session.status === 'open') return { state: 'open', checkoutUrl: session.url };
    const intent = typeof session.payment_intent === 'object' ? session.payment_intent : null;
    if (session.status === 'complete' && intent?.status === 'requires_capture') {
      return { state: 'held', gatewayTxId: intent.id };
    }
    return { state: 'expired' };
  }

  async expireHold(sessionId: string, idempotencyKey: string): Promise<void> {
    await this.request('POST', `/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, { idempotencyKey });
  }

  private intentOf(ref: PaymentRef): Promise<PaymentIntent> {
    if (!ref.holdTxId?.startsWith('pi_')) {
      return Promise.reject(new Error('Stripe: немає підтвердженого PaymentIntent для замовлення'));
    }
    return this.request<PaymentIntent>('GET', `/v1/payment_intents/${encodeURIComponent(ref.holdTxId)}`);
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    options: { form?: Record<string, string>; idempotencyKey?: string } = {},
  ): Promise<T> {
    const send = this.options.fetch ?? fetch;
    const response = await send(`${this.options.baseUrl.replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.options.secretKey}`,
        'Stripe-Version': STRIPE_API_VERSION,
        ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
      },
      ...(options.form ? { body: new URLSearchParams(options.form).toString() } : {}),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 5_000),
    });
    const body = (await response.json().catch(() => null)) as
      | (T & { error?: { code?: string; type?: string; param?: string } })
      | null;
    if (!response.ok || !body) {
      // Лише коди й назва параметра: тексти помилок шлюзу не потрапляють у БД і логи
      const reason = body?.error?.code ?? body?.error?.type ?? 'некоректна відповідь';
      const param = body?.error?.param ? ` (${body.error.param})` : '';
      throw new Error(`Stripe ${response.status}: ${reason}${param}`);
    }
    return body;
  }
}

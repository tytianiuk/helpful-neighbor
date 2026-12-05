/** Адаптери шлюзу, підпис вебхуків і конфігурація режимів. Без мережі: fetch інжектується. */
import { describe, expect, it, vi } from 'vitest';
import { envSchema } from '../../config/env.js';
import { MockPaymentGateway } from './mock-payment-gateway.js';
import { parsePaymentEvent } from './payment-events.js';
import { createPaymentGateway } from './payment-gateway.js';
import { StripePaymentGateway } from './stripe-payment-gateway.js';
import { SIGNATURE_TOLERANCE_SECONDS, signPayload, verifySignature } from './webhook-signature.js';

const ORDER = 'a1b2c3d4-e5f6-4890-abcd-ef1234567890';
const REF = { orderId: ORDER, holdTxId: 'pi_1' };

function stripe(responses: Array<[number, unknown]>, live = false) {
  const queue = [...responses];
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
    const [status, body] = queue.shift()!;
    return new Response(JSON.stringify(body), { status });
  });
  const gateway = new StripePaymentGateway({
    baseUrl: 'https://stripe.test',
    secretKey: 'sk_test_x',
    appUrl: 'http://localhost:5173/',
    live,
    fetch: fetchMock as unknown as typeof fetch,
  });
  const call = (index: number) => {
    const [url, init] = fetchMock.mock.calls[index]!;
    return {
      url,
      method: init.method,
      headers: init.headers as Record<string, string>,
      form: Object.fromEntries(new URLSearchParams(String(init.body ?? ''))),
    };
  };
  return { gateway, fetchMock, call };
}

describe('StripePaymentGateway', () => {
  it('HOLD: Checkout Session із ручним capture, Idempotency-Key та лише order_id', async () => {
    const { gateway, call } = stripe([[200, { id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' }]]);
    const createdAt = new Date('2026-12-05T10:00:00Z');
    const result = await gateway.hold(15_000, `${ORDER}:HOLD`, { orderId: ORDER, holdTxId: null, createdAt });

    expect(result).toEqual({ gatewayTxId: 'cs_1', pending: { checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_1' } });
    const request = call(0);
    expect(request.url).toBe('https://stripe.test/v1/checkout/sessions');
    expect(request.headers['Idempotency-Key']).toBe(`${ORDER}:HOLD`);
    expect(request.headers.Authorization).toBe('Bearer sk_test_x');
    expect(request.headers['Stripe-Version']).toBe('2026-11-18.endive');
    expect(request.form).not.toHaveProperty('payment_method_types[0]');
    expect(request.form).toMatchObject({
      'payment_intent_data[capture_method]': 'manual',
      'allowed_payment_method_types[0]': 'card',
      'payment_intent_data[metadata][order_id]': ORDER,
      'line_items[0][price_data][unit_amount]': '15000',
      'line_items[0][price_data][currency]': 'uah',
      expires_at: String(createdAt.getTime() / 1_000 + 35 * 60),
      success_url: `http://localhost:5173/customer/orders/${ORDER}?payment=success`,
    });
  });

  it('CAPTURE: читає PaymentIntent і списує з тим самим ключем', async () => {
    const { gateway, call } = stripe([
      [200, { id: 'pi_1', status: 'requires_capture' }],
      [200, { id: 'pi_1', status: 'succeeded' }],
    ]);
    await expect(gateway.capture(15_000, `${ORDER}:CAPTURE`, REF)).resolves.toEqual({ gatewayTxId: 'pi_1' });
    expect(call(1)).toMatchObject({ method: 'POST', url: 'https://stripe.test/v1/payment_intents/pi_1/capture' });
    expect(call(1).headers['Idempotency-Key']).toBe(`${ORDER}:CAPTURE`);
  });

  it('CAPTURE уже списаного — успіх без повторного списання', async () => {
    const { gateway, fetchMock } = stripe([[200, { id: 'pi_1', status: 'succeeded' }]]);
    await gateway.capture(15_000, `${ORDER}:CAPTURE`, REF);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('REFUND незахопленого холду скасовує PaymentIntent', async () => {
    const { gateway, call } = stripe([
      [200, { id: 'pi_1', status: 'requires_capture' }],
      [200, { id: 'pi_1', status: 'canceled' }],
    ]);
    await gateway.refund(15_000, `${ORDER}:REFUND`, REF);
    expect(call(1).url).toBe('https://stripe.test/v1/payment_intents/pi_1/cancel');
    expect(call(1).headers['Idempotency-Key']).toBe(`${ORDER}:REFUND`);
  });

  it('REFUND списаних коштів створює refund', async () => {
    const { gateway, call } = stripe([
      [200, { id: 'pi_1', status: 'succeeded' }],
      [200, { id: 're_1', status: 'pending' }],
    ]);
    await expect(gateway.refund(15_000, `${ORDER}:REFUND`, REF)).resolves.toEqual({ gatewayTxId: 're_1' });
    expect(call(1).form).toEqual({ payment_intent: 'pi_1', amount: '15000', 'metadata[order_id]': ORDER });
  });

  it('PAYOUT: у test mode симуляція без запиту, бойовими ключами — відмова', async () => {
    const test = stripe([]);
    await expect(test.gateway.payout(15_000, `${ORDER}:PAYOUT`, REF)).resolves.toEqual({
      gatewayTxId: `sim_po_${ORDER}:PAYOUT`,
    });
    expect(test.fetchMock).not.toHaveBeenCalled();
    await expect(stripe([], true).gateway.payout(15_000, `${ORDER}:PAYOUT`, REF)).rejects.toThrow('Stripe Connect');
  });

  it('помилка API містить лише код', async () => {
    const { gateway } = stripe([[402, { error: { code: 'card_declined', message: 'Деталі картки' } }]]);
    await expect(gateway.capture(15_000, 'k', REF)).rejects.toThrow(/^Stripe 402: card_declined$/);
  });

  it('без підтвердженого PaymentIntent запиту немає', async () => {
    const { gateway, fetchMock } = stripe([]);
    await expect(gateway.capture(15_000, 'k', { orderId: ORDER, holdTxId: 'cs_1' })).rejects.toThrow('PaymentIntent');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'open', url: 'https://checkout.stripe.com/x' }, { state: 'open', checkoutUrl: 'https://checkout.stripe.com/x' }],
    [{ status: 'complete', payment_intent: { id: 'pi_9', status: 'requires_capture' } }, { state: 'held', gatewayTxId: 'pi_9' }],
    [{ status: 'expired', payment_intent: null }, { state: 'expired' }],
  ])('стан сесії %o', async (session, expected) => {
    const { gateway } = stripe([[200, { id: 'cs_1', ...session }]]);
    await expect(gateway.holdState('cs_1')).resolves.toEqual(expected);
  });

  it('тайм-аут запиту перериває fetch', async () => {
    const hanging = (_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
    const gateway = new StripePaymentGateway({
      baseUrl: 'https://stripe.test',
      secretKey: 'sk_test_x',
      appUrl: 'http://localhost:5173',
      live: false,
      timeoutMs: 20,
      fetch: hanging as unknown as typeof fetch,
    });
    await expect(gateway.holdState('cs_1')).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});

describe('MockPaymentGateway', () => {
  it('детермінований результат; async HOLD чекає на оплату; PAYOUT симулюється', async () => {
    const ref = { orderId: ORDER, holdTxId: null };
    await expect(new MockPaymentGateway().hold(1, 'k', ref)).resolves.toEqual({ gatewayTxId: 'mock_k' });
    await expect(new MockPaymentGateway({ asyncHold: true }).hold(1, 'k', ref)).resolves.toEqual({
      gatewayTxId: 'mock_k',
      pending: { checkoutUrl: null },
    });
    await expect(new MockPaymentGateway().payout(1, 'k', ref)).resolves.toEqual({ gatewayTxId: 'sim_po_k' });
  });

  it('PAYMENT_MOCK_FAIL відхиляє лише перелічені операції', async () => {
    const gateway = new MockPaymentGateway({ failing: ['capture'] });
    await expect(gateway.capture(1, 'k', REF)).rejects.toThrow('capture');
    await expect(gateway.refund(1, 'k', REF)).resolves.toBeDefined();
  });
});

describe('Підпис вебхука', () => {
  const secret = 'whsec_unit';
  const body = Buffer.from('{"id":"evt_1"}');
  const now = 1_800_000_000_000;

  it('приймає власний підпис, зокрема поруч зі старим v1', () => {
    const header = signPayload(body, secret, now);
    expect(verifySignature(body, header, secret, now)).toBe(true);
    expect(verifySignature(body, header.replace(',v1=', `,v1=${'0'.repeat(64)},v1=`), secret, now)).toBe(true);
  });

  it.each([
    ['змінене тіло', () => verifySignature(Buffer.from('{"id":"evt_2"}'), signPayload(body, secret, now), secret, now)],
    ['чужий секрет', () => verifySignature(body, signPayload(body, 'whsec_other', now), secret, now)],
    ['порожній секрет', () => verifySignature(body, signPayload(body, '', now), '', now)],
    ['без заголовка', () => verifySignature(body, undefined, secret, now)],
    ['сміття', () => verifySignature(body, 't=abc,v1=zz', secret, now)],
    [
      'прострочений t',
      () => verifySignature(body, signPayload(body, secret, now), secret, now + (SIGNATURE_TOLERANCE_SECONDS + 1) * 1_000),
    ],
  ])('відхиляє: %s', (_name, check) => {
    expect(check()).toBe(false);
  });
});

describe('parsePaymentEvent', () => {
  const event = (type: string, object: object = {}) => ({
    id: 'evt_1',
    type,
    livemode: false,
    data: { object: { id: 'pi_1', amount: 100, currency: 'uah', metadata: { order_id: ORDER }, ...object } },
  });

  it('мапить типи Stripe та ігнорує решту', () => {
    expect(parsePaymentEvent(event('payment_intent.amount_capturable_updated'))?.kind).toBe('HOLD_SUCCEEDED');
    expect(parsePaymentEvent(event('charge.refunded', { amount_refunded: 40 }))?.amount).toBe(40);
    expect(parsePaymentEvent(event('customer.created'))).toBeNull();
    expect(parsePaymentEvent(event('payment_intent.succeeded', { metadata: {} }))).toBeNull();
  });
});

describe('Конфігурація платежів', () => {
  const parse = (patch: Record<string, string>) => envSchema.safeParse({ ...process.env, ...patch });
  const failed = (patch: Record<string, string>) => parse(patch).error?.issues.map((i) => i.path.join('.'));
  const gatewayEnv = (patch: Record<string, string>) => createPaymentGateway(parse(patch).data!);

  it('mock типовий і не потребує ключів', () => {
    expect(parse({ PAYMENT_GATEWAY_SECRET: '', PAYMENT_WEBHOOK_SECRET: '' }).success).toBe(true);
    expect(gatewayEnv({})).toBeInstanceOf(MockPaymentGateway);
  });

  it.each([
    ['sandbox', 'sk_live_1'],
    ['production', 'sk_test_1'],
  ])('%s відхиляє ключ %s', (mode, key) => {
    expect(
      failed({ PAYMENT_GATEWAY_MODE: mode, PAYMENT_GATEWAY_SECRET: key, PAYMENT_WEBHOOK_SECRET: '' }),
    ).toEqual(['PAYMENT_GATEWAY_SECRET', 'PAYMENT_WEBHOOK_SECRET']);
  });

  it('sandbox із тестовими ключами дає адаптер Stripe', () => {
    const gateway = gatewayEnv({
      PAYMENT_GATEWAY_MODE: 'sandbox',
      PAYMENT_GATEWAY_SECRET: 'sk_test_1',
      PAYMENT_WEBHOOK_SECRET: 'whsec_1',
    });
    expect(gateway).toBeInstanceOf(StripePaymentGateway);
  });

  it('mock у NODE_ENV=production не стартує', () => {
    expect(() => gatewayEnv({ NODE_ENV: 'production', TELEGRAM_WEBHOOK_SECRET: 'x'.repeat(20) })).toThrow('mock');
  });

  it('PAYMENT_MOCK_FAIL приймає лише відомі операції', () => {
    expect(parse({ PAYMENT_MOCK_FAIL: 'hold, payout' }).data?.PAYMENT_MOCK_FAIL).toEqual(['hold', 'payout']);
    expect(parse({ PAYMENT_MOCK_FAIL: 'void' }).success).toBe(false);
  });
});

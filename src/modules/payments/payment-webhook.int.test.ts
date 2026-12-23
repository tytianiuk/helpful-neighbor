/** Вебхуки шлюзу та асинхронний HOLD на реальних PostgreSQL, Redis і LocalStack (`docker compose up -d`). */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../../shared/database/pool.js';
import { redis } from '../../shared/redis/client.js';
import {
  app,
  createCustomer,
  createExecutor,
  createModerator,
  createOrder,
  dbOrder,
  expectWiped,
  get,
  orderPayload,
  pendingConfirmationOrder,
  post,
  sagaSteps,
  setupIntegration,
  type TestUser,
} from '../../test/int-helpers.js';
import { createSearchTimeoutWorker } from '../../workers/search-timeout.worker.js';
import { PaymentRetryWorker } from '../../workers/payment-retry.worker.js';
import { connectionHub } from '../realtime/connection-hub.js';
import { paymentGateway } from './payment-gateway.js';
import { PAYMENT_RETRY_QUEUE, PaymentRetryQueue } from './payment-retry.queue.js';
import { PaymentSagaService } from './payment-saga.service.js';
import { sagaStepsRepository } from './saga-steps.repository.js';
import { signPayload } from './webhook-signature.js';

setupIntegration();

const CHECKOUT = 'https://checkout.stripe.com/c/pay/cs_test_1';

afterEach(async () => {
  vi.restoreAllMocks();
  await redis.del(PAYMENT_RETRY_QUEUE);
});

function event(type: string, orderId: string, patch: { id?: string; objectId?: string; amount?: number } = {}) {
  return {
    id: patch.id ?? `evt_${randomUUID()}`,
    type,
    livemode: false,
    data: {
      object: {
        id: patch.objectId ?? `pi_${orderId}`,
        amount: patch.amount ?? 15_000,
        currency: 'uah',
        metadata: { order_id: orderId },
      },
    },
  };
}

function deliver(body: object, signature?: string) {
  const payload = Buffer.from(JSON.stringify(body));
  return app.inject({
    method: 'POST',
    url: '/api/v1/webhooks/payments',
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signature ?? signPayload(payload, process.env.PAYMENT_WEBHOOK_SECRET!),
    },
    payload,
  });
}

/** Шлюз із оплатою на сторонній сторінці: HOLD повертає сесію й чекає. */
async function awaitingPayment() {
  vi.spyOn(paymentGateway, 'hold').mockImplementation(async (_amount, _key, ref) => ({
    gatewayTxId: `cs_${ref.orderId}`,
    pending: { checkoutUrl: CHECKOUT },
  }));
  vi.spyOn(paymentGateway, 'holdState').mockResolvedValue({ state: 'open', checkoutUrl: CHECKOUT });
  const customer = await createCustomer();
  const key = randomUUID();
  const res = await post(customer, '/orders', orderPayload(), key);
  expect(res.statusCode).toBe(201);
  return { customer, key, res, id: res.json().id as string };
}

async function holdStep(id: string) {
  return (await sagaStepsRepository.find(id, 'HOLD'))!;
}

async function transitions(id: string): Promise<string[]> {
  const result = await pool.query<{ to: string }>(
    `SELECT metadata->>'to' AS to FROM audit_logs
      WHERE order_id = $1 AND action IN ('ORDER_CREATED', 'ORDER_STATUS_CHANGED') ORDER BY created_at, ctid`,
    [id],
  );
  return result.rows.map((row) => row.to);
}

async function makeStale(id: string) {
  await pool.query(`UPDATE orders SET created_at = NOW() - INTERVAL '31 minutes' WHERE id = $1`, [id]);
}

describe('Асинхронний HOLD', () => {
  it('PENDING_PAYMENT з посиланням на оплату; повтор із ключем повертає те саме', async () => {
    const { customer, key, res, id } = await awaitingPayment();

    expect(res.json()).toMatchObject({
      status: 'PENDING_PAYMENT',
      search_expires_at: null,
      payment: { checkout_url: CHECKOUT, mock: true },
    });
    expect(await holdStep(id)).toMatchObject({ status: 'PENDING', gateway_tx_id: `cs_${id}` });
    expect((await post(customer, '/orders', orderPayload(), key)).json()).toEqual(res.json());
    expect(paymentGateway.hold).toHaveBeenCalledTimes(1);
    expect((await get(customer, `/orders/${id}`)).json().payment).toEqual({ checkout_url: CHECKOUT, mock: true });
  });

  it('вебхук переводить у SEARCHING і сповіщає замовника через WS', async () => {
    const { customer, id } = await awaitingPayment();
    const sent = vi.spyOn(connectionHub, 'sendTo');

    const res = await deliver(event('payment_intent.amount_capturable_updated', id));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, result: 'PROCESSED' });
    expect((await dbOrder(id)).status).toBe('SEARCHING');
    expect(await holdStep(id)).toMatchObject({ status: 'SUCCEEDED', gateway_tx_id: `pi_${id}` });
    expect(sent).toHaveBeenCalledWith([customer.guid], {
      type: 'ORDER_STATUS_CHANGED',
      payload: { order_id: id, status: 'SEARCHING', updated_at: expect.any(String) },
    });
    expect((await get(customer, `/orders/${id}`)).json()).not.toHaveProperty('payment');
  });

  it('повторна й паралельна доставка: один перехід і одна подія', async () => {
    const { id } = await awaitingPayment();
    const sent = vi.spyOn(connectionHub, 'sendTo');
    const paid = event('payment_intent.amount_capturable_updated', id);

    const parallel = await Promise.all([deliver(paid), deliver(paid), deliver(paid)]);
    const again = await deliver(paid);

    expect(parallel.map((r) => r.json().result).sort()).toEqual(['DUPLICATE', 'DUPLICATE', 'PROCESSED']);
    expect(again.json().result).toBe('DUPLICATE');
    expect(await transitions(id)).toEqual(['PENDING_PAYMENT', 'SEARCHING']);
    expect(sent.mock.calls.filter(([, message]) => message.type === 'ORDER_STATUS_CHANGED')).toHaveLength(1);
  });

  it('checkout.session.expired → CANCELLED, HOLD = FAILED, PII затерто', async () => {
    const { id } = await awaitingPayment();

    await deliver(event('checkout.session.expired', id, { objectId: `cs_${id}` }));

    expect((await dbOrder(id)).status).toBe('CANCELLED');
    await expectWiped(id);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'FAILED' });
  });

  it('без чинного підпису — 401 і жодних змін', async () => {
    const { id } = await awaitingPayment();
    const paid = event('payment_intent.amount_capturable_updated', id);

    for (const signature of ['', 't=1,v1=00', signPayload(Buffer.from(JSON.stringify(paid)), 'whsec_forged')]) {
      const res = await deliver(paid, signature);
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('UNAUTHORIZED');
    }
    expect((await dbOrder(id)).status).toBe('PENDING_PAYMENT');
  });

  it('чужа сума, невідоме замовлення, інший тип чи livemode ігноруються', async () => {
    const { id } = await awaitingPayment();
    const ignored = [
      event('payment_intent.amount_capturable_updated', id, { amount: 1 }),
      event('payment_intent.amount_capturable_updated', randomUUID()),
      event('customer.created', id),
      { ...event('payment_intent.amount_capturable_updated', id), livemode: true },
    ];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    for (const body of ignored) expect((await deliver(body)).json().result).toBe('IGNORED');
    expect((await dbOrder(id)).status).toBe('PENDING_PAYMENT');
  });

  it('вебхук, що випередив збереження відповіді, не зациклює створення', async () => {
    vi.spyOn(paymentGateway, 'hold').mockImplementation(async (_amount, _key, ref) => {
      expect((await deliver(event('payment_intent.amount_capturable_updated', ref.orderId))).statusCode).toBe(200);
      return { gatewayTxId: `cs_${ref.orderId}`, pending: { checkoutUrl: CHECKOUT } };
    });
    const res = await post(await createCustomer(), '/orders', orderPayload());

    expect(res.statusCode).toBe(201);
    expect(res.json().status).toBe('SEARCHING');
    expect(res.json()).not.toHaveProperty('payment');
    expect(await holdStep(res.json().id)).toMatchObject({ status: 'SUCCEEDED' });
  });
});

describe('Тайм-аут оплати (SearchTimeoutWorker)', () => {
  it('неоплачене понад 30 хв: сесія закривається, CANCELLED; свіже не чіпається', async () => {
    const fresh = (await awaitingPayment()).id;
    const { id } = await awaitingPayment();
    const expire = vi.spyOn(paymentGateway, 'expireHold').mockResolvedValue();
    await makeStale(id);

    expect(await createSearchTimeoutWorker().runOnce()).toBe(1);

    expect(expire).toHaveBeenCalledWith(`cs_${id}`, `${id}:HOLD:expire`);
    expect((await dbOrder(id)).status).toBe('CANCELLED');
    await expectWiped(id);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'FAILED' });
    expect((await dbOrder(fresh)).status).toBe('PENDING_PAYMENT');
  });

  it('вебхук загубився, але холд оплачено → SEARCHING', async () => {
    const { id } = await awaitingPayment();
    vi.spyOn(paymentGateway, 'holdState').mockResolvedValue({ state: 'held', gatewayTxId: `pi_${id}` });
    await makeStale(id);

    await createSearchTimeoutWorker().runOnce();

    expect((await dbOrder(id)).status).toBe('SEARCHING');
    expect(await holdStep(id)).toMatchObject({ status: 'SUCCEEDED', gateway_tx_id: `pi_${id}` });
  });

  it('шлюз недоступний: замовлення чекає наступного проходу', async () => {
    const { id } = await awaitingPayment();
    vi.spyOn(paymentGateway, 'holdState').mockRejectedValue(new Error('503'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await makeStale(id);

    await createSearchTimeoutWorker().runOnce();
    expect((await dbOrder(id)).status).toBe('PENDING_PAYMENT');

    // Щоб замовлення не лишилось простроченим для інших тестів
    await deliver(event('checkout.session.expired', id));
  });

  it('пізній холд після скасування одразу компенсується REFUND', async () => {
    const { id } = await awaitingPayment();
    await deliver(event('checkout.session.expired', id));
    const refund = vi.spyOn(paymentGateway, 'refund');

    await deliver(event('payment_intent.amount_capturable_updated', id));

    expect((await dbOrder(id)).status).toBe('CANCELLED');
    expect(refund).toHaveBeenCalledWith(15_000, `${id}:REFUND`, { orderId: id, holdTxId: `pi_${id}` });
    expect(await sagaSteps(id)).toEqual({ HOLD: 'COMPENSATED', REFUND: 'SUCCEEDED' });
  });
});

describe('Повний життєвий цикл саги', () => {
  async function accepted(executor: TestUser, id: string) {
    expect((await post(executor, `/orders/${id}/accept`)).statusCode).toBe(200);
  }

  it('HOLD (вебхук) → CAPTURE → PAYOUT; події про списання нічого не дублюють', async () => {
    const flow = await pendingConfirmationOrder();
    const capture = vi.spyOn(paymentGateway, 'capture');
    const payout = vi.spyOn(paymentGateway, 'payout');

    expect((await post(flow.customer, `/orders/${flow.id}/confirm`)).statusCode).toBe(200);
    await deliver(event('payment_intent.succeeded', flow.id));

    expect(await sagaSteps(flow.id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'SUCCEEDED', PAYOUT: 'SUCCEEDED' });
    expect(capture).toHaveBeenCalledTimes(1);
    expect(payout).toHaveBeenCalledTimes(1);
    expect((await sagaStepsRepository.find(flow.id, 'PAYOUT'))!.gateway_tx_id).toBe(`sim_po_${flow.id}:PAYOUT`);
  });

  it('HOLD → REFUND за вердиктом модератора', async () => {
    const flow = await pendingConfirmationOrder();
    const dispute = await post(flow.customer, `/orders/${flow.id}/dispute`, { reason: 'Не виконано' });
    const moderator = await createModerator();
    const resolved = await post(moderator, `/admin/disputes/${dispute.json().dispute_id}/resolve`, {
      resolution: 'REFUND_CUSTOMER',
    });
    expect(resolved.statusCode).toBe(200);
    await deliver(event('payment_intent.canceled', flow.id));

    expect(await sagaSteps(flow.id)).toEqual({ HOLD: 'COMPENSATED', REFUND: 'SUCCEEDED' });
  });

  it('вебхук CAPTURE, поки крок чекає в черзі: SUCCEEDED + PAYOUT, воркер не списує вдруге', async () => {
    const flow = await pendingConfirmationOrder();
    const capture = vi.spyOn(paymentGateway, 'capture').mockRejectedValueOnce(new Error('503'));
    await post(flow.customer, `/orders/${flow.id}/confirm`);
    expect(await sagaSteps(flow.id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'PENDING' });

    await deliver(event('payment_intent.succeeded', flow.id));
    expect(await sagaSteps(flow.id)).toEqual({ HOLD: 'SUCCEEDED', CAPTURE: 'SUCCEEDED', PAYOUT: 'SUCCEEDED' });

    const later = () => Date.now() + 86_400_000;
    const queue = new PaymentRetryQueue(later);
    await new PaymentRetryWorker(queue, new PaymentSagaService(paymentGateway, sagaStepsRepository, queue), later)
      .processNext();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(await redis.llen(PAYMENT_RETRY_QUEUE)).toBe(0);
  });

  it('вебхук REFUND завершує крок, що чекав повтору; refund.failed → FAILED з аудитом', async () => {
    const customer = await createCustomer();
    const id = await createOrder(customer);
    vi.spyOn(paymentGateway, 'refund').mockRejectedValueOnce(new Error('503'));
    await post(customer, `/orders/${id}/cancel`);
    expect(await sagaSteps(id)).toEqual({ HOLD: 'SUCCEEDED', REFUND: 'PENDING' });

    await deliver(event('charge.refunded', id, { objectId: 'ch_1', amount: 0 })); // часткова сума ігнорується
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await deliver(event('payment_intent.canceled', id));
    expect(await sagaSteps(id)).toEqual({ HOLD: 'COMPENSATED', REFUND: 'SUCCEEDED' });

    await deliver(event('refund.failed', id, { objectId: 're_1' }));
    expect(await sagaSteps(id)).toEqual({ HOLD: 'COMPENSATED', REFUND: 'FAILED' });
    const audit = await pool.query(`SELECT 1 FROM audit_logs WHERE order_id = $1 AND action = 'PAYMENT_REFUND_FAILED'`, [
      id,
    ]);
    expect(audit.rowCount).toBe(1);
  });

  it('скасування прийнятого виконавцем замовлення після асинхронного HOLD бере PaymentIntent із вебхука', async () => {
    const { id } = await awaitingPayment();
    await deliver(event('payment_intent.amount_capturable_updated', id));
    const executor = await createExecutor();
    await accepted(executor, id);
    const refund = vi.spyOn(paymentGateway, 'refund');

    expect((await post(executor, `/orders/${id}/cancel`)).statusCode).toBe(200);
    expect(refund).toHaveBeenCalledWith(15_000, `${id}:REFUND`, { orderId: id, holdTxId: `pi_${id}` });
  });
});

describe('POST /orders/{id}/mock-payment', () => {
  const pay = (user: TestUser, id: string, outcome: string) =>
    post(user, `/orders/${id}/mock-payment`, { outcome });

  it('замовник підтверджує або відхиляє оплату', async () => {
    const paid = await awaitingPayment();
    expect((await pay(paid.customer, paid.id, 'succeeded')).json()).toEqual({ id: paid.id, status: 'SEARCHING' });
    expect((await pay(paid.customer, paid.id, 'succeeded')).statusCode).toBe(409);

    const declined = await awaitingPayment();
    expect((await pay(declined.customer, declined.id, 'failed')).json().status).toBe('CANCELLED');
    await expectWiped(declined.id);
  });

  it('чужому користувачу — 403', async () => {
    const { id } = await awaitingPayment();
    expect((await pay(await createCustomer(), id, 'succeeded')).statusCode).toBe(403);
    expect((await dbOrder(id)).status).toBe('PENDING_PAYMENT');
  });
});

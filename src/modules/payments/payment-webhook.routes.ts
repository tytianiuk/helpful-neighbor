import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { authenticate } from '../auth/auth.middleware.js';
import { orderParamsSchema } from '../orders/orders.schemas.js';
import { paymentWebhookService } from './payment-webhook.service.js';
import { SIGNATURE_HEADER } from './webhook-signature.js';

/** POST /api/v1/webhooks/payments — без сесії; джерело підтверджується підписом шлюзу. */
export const paymentWebhookRoutes: FastifyPluginAsync = async (app) => {
  // Підпис рахується від сирих байтів; парсер діє лише в межах цього плагіна
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));

  app.post('/webhooks/payments', async (request) => {
    const header = request.headers[SIGNATURE_HEADER];
    const raw = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const result = await paymentWebhookService.handle(raw, typeof header === 'string' ? header : undefined);
    return env.PAYMENT_GATEWAY_MODE === 'mock' ? { received: true, result } : { received: true };
  });
};

const mockPaymentSchema = z.object({ outcome: z.enum(['succeeded', 'failed']) }).strict();

export const mockPaymentEnabled = (config = env): boolean =>
  config.PAYMENT_GATEWAY_MODE === 'mock' && config.NODE_ENV !== 'production';

/** Імітація сторінки оплати; реєструється лише в mock поза production. */
export const mockPaymentRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  app.post('/orders/:id/mock-payment', async (request) => {
    const { id } = orderParamsSchema.parse(request.params);
    const { outcome } = mockPaymentSchema.parse(request.body);
    return paymentWebhookService.mockPayment(request.auth.userGuid, id, outcome);
  });
};

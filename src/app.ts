import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { env } from './config/env.js';
import { registerAuthContext } from './modules/auth/auth.middleware.js';
import { authRoutes } from './modules/auth/auth.routes.js';
import { disputesRoutes } from './modules/disputes/disputes.routes.js';
import { geoRoutes } from './modules/geo/geo.routes.js';
import { executorRoutes } from './modules/orders/executor.routes.js';
import { ordersRoutes } from './modules/orders/orders.routes.js';
import { mockPaymentEnabled, mockPaymentRoutes, paymentWebhookRoutes } from './modules/payments/payment-webhook.routes.js';
import { realtimeRoutes } from './modules/realtime/realtime.routes.js';
import { redactUrlToken } from './modules/realtime/redact-url.js';
import { telegramRoutes } from './modules/users/telegram.routes.js';
import { usersRoutes } from './modules/users/users.routes.js';
import { checkPostgres } from './shared/database/pool.js';
import { registerErrorHandler } from './shared/errors/app-error.js';
import { checkRedis } from './shared/redis/client.js';

const HEALTH_TIMEOUT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Тайм-аут ${ms} мс`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level:
        env.NODE_ENV === 'test'
          ? 'silent'
          : env.NODE_ENV === 'production'
            ? 'info'
            : 'debug',
      // Токени сесії не повинні потрапляти в логи
      redact: ['req.headers.authorization'],
      serializers: {
        req: (request) => ({
          method: request.method,
          url: redactUrlToken(request.url),
          host: request.host,
          remoteAddress: request.ip,
        }),
      },
    },
    trustProxy: true,
  });

  registerErrorHandler(app);

  await app.register(cors, {
    origin: env.NODE_ENV === 'production' ? [env.APP_URL] : true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
  });

  // Вхідні повідомлення /ws/v1 — лише короткі пінги координат
  await app.register(websocket, { options: { maxPayload: 4 * 1024 } });

  registerAuthContext(app);

  app.get('/health', async (_request, reply) => {
    const [pg, rd] = await Promise.allSettled([
      withTimeout(checkPostgres(), HEALTH_TIMEOUT_MS),
      withTimeout(checkRedis(), HEALTH_TIMEOUT_MS),
    ]);

    const postgres = pg.status === 'fulfilled' ? 'up' : 'down';
    const redis = rd.status === 'fulfilled' ? 'up' : 'down';
    const healthy = postgres === 'up' && redis === 'up';

    if (pg.status === 'rejected') app.log.error({ err: pg.reason }, 'Health: PostgreSQL недоступний');
    if (rd.status === 'rejected') app.log.error({ err: rd.reason }, 'Health: Redis недоступний');

    return reply.status(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'degraded',
      checks: { postgres, redis },
      timestamp: new Date().toISOString(),
    });
  });

  await app.register(authRoutes, { prefix: '/api/v1' });
  await app.register(usersRoutes, { prefix: '/api/v1' });
  await app.register(telegramRoutes, { prefix: '/api/v1' });
  await app.register(geoRoutes, { prefix: '/api/v1' });
  await app.register(executorRoutes, { prefix: '/api/v1' });
  await app.register(ordersRoutes, { prefix: '/api/v1' });
  await app.register(disputesRoutes, { prefix: '/api/v1' });
  await app.register(paymentWebhookRoutes, { prefix: '/api/v1' });
  if (mockPaymentEnabled()) await app.register(mockPaymentRoutes, { prefix: '/api/v1' });
  await app.register(realtimeRoutes); // /ws/v1 — без префікса /api

  return app;
}
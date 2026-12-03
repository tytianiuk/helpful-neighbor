import type { FastifyPluginAsync } from 'fastify';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import {
  completeSchema,
  createOrderSchema,
  idempotencyKey,
  listQuerySchema,
  nearbyQuerySchema,
  orderParamsSchema,
  uploadUrlSchema,
} from './orders.schemas.js';
import { ordersService } from './orders.service.js';

export const ordersRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  const executorOnly = { preHandler: [requireRole('EXECUTOR')] };

  app.get('/orders/nearby', executorOnly, async (request) => {
    const query = nearbyQuerySchema.parse(request.query);
    return ordersService.findNearby(request.auth.userGuid, query);
  });

  app.post('/orders', async (request, reply) => {
    const key = idempotencyKey(request);
    const input = createOrderSchema.parse(request.body);
    const order = await ordersService.create(request.auth.userGuid, key, input);
    return reply.status(201).send(order);
  });

  app.get('/orders', async (request) => {
    return ordersService.list(request.auth.userGuid, listQuerySchema.parse(request.query));
  });

  app.get('/orders/:id', async (request) => {
    const { id } = orderParamsSchema.parse(request.params);
    return ordersService.getById(request.auth.userGuid, id);
  });

  app.post('/orders/:id/accept', executorOnly, async (request) => {
    const { id } = orderParamsSchema.parse(request.params);
    return ordersService.accept(request.auth.userGuid, idempotencyKey(request), id);
  });

  app.post('/orders/:id/upload-url', async (request) => {
    const { id } = orderParamsSchema.parse(request.params);
    const { content_type } = uploadUrlSchema.parse(request.body);
    return ordersService.createUploadUrl(request.auth.userGuid, id, content_type);
  });

  app.post('/orders/:id/complete', async (request) => {
    const { id } = orderParamsSchema.parse(request.params);
    const key = idempotencyKey(request);
    const { s3_key } = completeSchema.parse(request.body);
    return ordersService.complete(request.auth.userGuid, key, id, s3_key);
  });

  // Дії без тіла запиту
  for (const action of ['start', 'confirm', 'cancel'] as const) {
    app.post(`/orders/:id/${action}`, async (request) => {
      const { id } = orderParamsSchema.parse(request.params);
      return ordersService[action](request.auth.userGuid, idempotencyKey(request), id);
    });
  }
};

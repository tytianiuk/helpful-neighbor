import type { FastifyPluginAsync } from 'fastify';
import { authenticate } from '../auth/auth.middleware.js';
import { idempotencyKey, orderParamsSchema as idParamsSchema } from '../orders/orders.schemas.js';
import { ordersService } from '../orders/orders.service.js';
import { openDisputeSchema, resolveDisputeSchema } from './disputes.schemas.js';
import { disputesService } from './disputes.service.js';

export const disputesRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  app.post('/orders/:id/dispute', async (request, reply) => {
    const { id } = idParamsSchema.parse(request.params);
    const key = idempotencyKey(request);
    const { reason } = openDisputeSchema.parse(request.body);
    const dispute = await ordersService.openDispute(request.auth.userGuid, key, id, reason);
    return reply.status(201).send(dispute);
  });

  app.get('/disputes/:id', async (request, reply) => {
    const { id } = idParamsSchema.parse(request.params);
    // Відповідь модератору містить PII — не кешувати
    reply.header('Cache-Control', 'no-store');
    return disputesService.getById(request.auth.userGuid, id);
  });

  app.get('/admin/disputes', async (request) => disputesService.listOpen(request.auth.userGuid));

  app.post('/admin/disputes/:id/resolve', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    const key = idempotencyKey(request);
    const { resolution } = resolveDisputeSchema.parse(request.body);
    return ordersService.resolveDispute(request.auth.userGuid, key, id, resolution);
  });
};

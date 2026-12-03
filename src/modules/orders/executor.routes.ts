import type { FastifyPluginAsync } from 'fastify';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { executorStatusSchema, locationSchema } from './orders.schemas.js';
import { presenceService } from './presence.service.js';

export const executorRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);
  app.addHook('preHandler', requireRole('EXECUTOR'));

  app.put('/executor/status', async (request) => {
    const input = executorStatusSchema.parse(request.body);
    return input.status === 'ONLINE'
      ? presenceService.goOnline(request.auth.userGuid, input.lat, input.lng)
      : presenceService.goOffline(request.auth.userGuid);
  });

  app.post('/executor/location', async (request, reply) => {
    const { lat, lng } = locationSchema.parse(request.body);
    await presenceService.updateLocation(request.auth.userGuid, lat, lng);
    return reply.status(204).send();
  });
};

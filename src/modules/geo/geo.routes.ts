import type { FastifyPluginAsync } from 'fastify';
import { authenticate } from '../auth/auth.middleware.js';
import { reverseQuerySchema } from './geo.schemas.js';
import { geoService } from './geo.service.js';

export const geoRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticate);

  app.get('/geo/reverse', async (request, reply) => {
    const query = reverseQuerySchema.parse(request.query);
    void reply.header('Cache-Control', 'no-store');
    return geoService.reverse(request.auth.userGuid, query, (reason) =>
      request.log.warn({ reason }, 'Геокодер недоступний'),
    );
  });
};

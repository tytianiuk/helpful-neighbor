import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate } from './auth.middleware.js';
import { authService } from './auth.service.js';

const googleLoginSchema = z.object({
  id_token: z.string().min(1, 'id_token є обов\'язковим'),
});

export const authRoutes: FastifyPluginAsync = async (app) => {
  // POST /api/v1/auth/google
  app.post('/auth/google', async (request, reply) => {
    const { id_token } = googleLoginSchema.parse(request.body);
    const result = await authService.loginWithGoogle(id_token);
    return reply.status(200).send(result);
  });

  // POST /api/v1/auth/logout
  app.post('/auth/logout', { preHandler: [authenticate] }, async (request, reply) => {
    await authService.logout(request.auth.userGuid, request.auth.tokenHash);
    return reply.status(204).send();
  });
};
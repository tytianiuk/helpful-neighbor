import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticate } from '../auth/auth.middleware.js';
import { dataExportService } from './data-export.service.js';
import { phoneVerificationService } from './phone-verification.service.js';
import { PHONE_E164_RE } from './phone.js';
import { usersService } from './users.service.js';

const updateProfileSchema = z
  .object({
    full_name: z.string().trim().min(1).max(120).optional(),
    phone: z
      .string()
      .trim()
      .regex(PHONE_E164_RE, 'Телефон має бути у міжнародному форматі, напр. +380671234567')
      .optional(),
    home_address: z.string().trim().min(1).max(255).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'Потрібно вказати хоча б одне поле профілю',
  });

export const usersRoutes: FastifyPluginAsync = async (app) => {
  // Усі ендпоінти цього плагіна вимагають автентифікації.
  app.addHook('preHandler', authenticate);

  // GET /api/v1/me
  app.get('/me', async (request, reply) => {
    const profile = await usersService.getProfile(request.auth.userGuid);
    return reply.status(200).send(profile);
  });

  // GET /api/v1/me/export  (GDPR-експорт власних даних)
  app.get('/me/export', async (request, reply) => {
    const data = await dataExportService.exportData(request.auth.userGuid);
    return reply.header('Cache-Control', 'no-store').send(data);
  });

  // PATCH /api/v1/me/profile
  app.patch('/me/profile', async (request, reply) => {
    const input = updateProfileSchema.parse(request.body);
    const profile = await usersService.updateProfile(request.auth.userGuid, request.auth.tokenHash, input);
    return reply.status(200).send(profile);
  });

  // POST /api/v1/me/phone/telegram-link
  app.post('/me/phone/telegram-link', async (request) => {
    return phoneVerificationService.createLink(request.auth.userGuid);
  });

  // DELETE /api/v1/me  (GDPR-видалення)
  app.delete('/me', async (request, reply) => {
    await usersService.deleteAccount(request.auth.userGuid, request.auth.tokenHash);
    return reply.status(204).send();
  });
};
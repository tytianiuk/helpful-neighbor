import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors/app-error.js';
import { phoneVerificationService } from './phone-verification.service.js';

/** Лише потрібні поля Update; решта відкидається. */
const updateSchema = z.object({
  message: z.object({
    chat: z.object({ id: z.number().int(), type: z.string() }),
    from: z.object({ id: z.number().int() }),
    text: z.string().optional(),
    contact: z.object({ phone_number: z.string().max(32), user_id: z.number().int().optional() }).optional(),
  }),
});

export interface TelegramRoutesOptions {
  secret?: string;
  mode?: 'mock' | 'webhook';
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

export const telegramRoutes: FastifyPluginAsync<TelegramRoutesOptions> = async (app, options) => {
  const secret = options.secret ?? env.TELEGRAM_WEBHOOK_SECRET;
  const mode = options.mode ?? env.TELEGRAM_BOT_MODE;

  // POST /api/v1/webhooks/telegram — без сесії; джерело підтверджується секретом
  app.post(
    '/webhooks/telegram',
    {
      onRequest: async (request) => {
        if (!secret) return;
        const header = request.headers['x-telegram-bot-api-secret-token'];
        if (typeof header !== 'string' || !timingSafeEqual(digest(header), digest(secret))) {
          throw new AppError('UNAUTHORIZED', 'Недійсний секрет вебхука');
        }
      },
    },
    async (request) => {
      const update = updateSchema.safeParse(request.body);
      // 200 і для непідтримуваних оновлень, інакше Telegram повторюватиме їх
      const result = update.success ? await phoneVerificationService.handleUpdate(update.data) : 'IGNORED';
      // У mock-режимі бота немає, тож результат віддається у відповіді (тести, Postman, PWA)
      return mode === 'mock' ? { ok: true, result } : { ok: true };
    },
  );
};

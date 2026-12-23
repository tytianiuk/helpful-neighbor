import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { env, type Env } from '../../config/env.js';
import { AppError } from '../../shared/errors/app-error.js';
import { handleRawUpdate } from './telegram-update.js';

export interface TelegramRoutesOptions {
  secret?: string;
  mode?: Env['TELEGRAM_BOT_MODE'];
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

export const telegramRoutes: FastifyPluginAsync<TelegramRoutesOptions> = async (app, options) => {
  const secret = options.secret ?? env.TELEGRAM_WEBHOOK_SECRET;
  const mode = options.mode ?? env.TELEGRAM_BOT_MODE;
  // У polling оновлення забирає воркер; відкритий вебхук дозволив би підробити контакт (ADR_009)
  if (mode === 'polling') return;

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
      // 200 і для непідтримуваних оновлень, інакше Telegram повторюватиме їх
      const result = await handleRawUpdate(request.body);
      // У mock-режимі бота немає, тож результат віддається у відповіді (тести, Postman, PWA)
      return mode === 'mock' ? { ok: true, result } : { ok: true };
    },
  );
};

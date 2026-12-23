import 'dotenv/config';
import { z } from 'zod';

/** Типове ім'я лише для mock-режиму: зі справжнім ботом ім'я задається явно (ADR_009). */
const MOCK_BOT_USERNAME = 'neighbor_helper_bot';

export const envSchema = z.object({
  // Застосунок
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_URL: z.string().url().default('http://localhost:3000'),
  WORKERS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v: string) => v === 'true'),

  // PostgreSQL
  POSTGRES_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  POSTGRES_USER: z.string().min(1),
  POSTGRES_PASSWORD: z.string().min(1),
  POSTGRES_DB: z.string().min(1),
  DATABASE_URL: z
    .string()
    .url()
    .refine((v: string) => v.startsWith('postgres://') || v.startsWith('postgresql://'), {
      message: 'DATABASE_URL має починатися з postgres:// або postgresql://',
    }),

  // Redis
  REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
  REDIS_URL: z
    .string()
    .url()
    .refine((v: string) => v.startsWith('redis://') || v.startsWith('rediss://'), {
      message: 'REDIS_URL має починатися з redis:// або rediss://',
    }),

  // Об'єктне сховище S3 / LocalStack
  S3_PORT: z.coerce.number().int().min(1).max(65535).default(9000),
  S3_ENDPOINT: z.string().url(),
  S3_REGION: z.string().min(1),
  S3_BUCKET: z.string().min(3),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v: string) => v === 'true'),

  // Безпека та ізоляція PII
  PII_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'PII_ENCRYPTION_KEY має бути 64 hex-символи (256 біт для AES-256-GCM)'),
  GOOGLE_SUB_HASH_PEPPER: z.string().min(8),
  PHONE_HASH_PEPPER: z.string().min(16),

  // Автентифікація Google OAuth 2.0
  GOOGLE_CLIENT_ID: z.string().min(1),

  // Зворотне геокодування (ADR_014); порожній рядок вимикає
  GEOCODER_URL: z.union([z.literal(''), z.string().url()]).default('https://nominatim.openstreetmap.org'),

  // Платіжний шлюз Stripe (ADR_013); порожній секрет = не задано
  PAYMENT_GATEWAY_MODE: z.enum(['mock', 'sandbox', 'production']).default('mock'),
  PAYMENT_GATEWAY_URL: z.string().url().default('https://api.stripe.com'),
  PAYMENT_GATEWAY_SECRET: z.string().default(''),
  PAYMENT_WEBHOOK_SECRET: z.string().default(''),
  PAYMENT_MOCK_HOLD: z.enum(['sync', 'async']).default('sync'),
  PAYMENT_MOCK_FAIL: z
    .string()
    .default('')
    .transform((value) => value.split(',').map((item) => item.trim()).filter(Boolean))
    .pipe(z.array(z.enum(['hold', 'capture', 'payout', 'refund']))),

  // Telegram-бот підтвердження телефону (ADR_009); порожній рядок = не задано
  TELEGRAM_BOT_MODE: z.enum(['mock', 'polling', 'webhook']).default('mock'),
  TELEGRAM_BOT_USERNAME: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().regex(/^[A-Za-z0-9_]{5,32}$/, "TELEGRAM_BOT_USERNAME — ім'я бота без @").optional(),
  ),
  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_WEBHOOK_SECRET: z
    .string()
    .regex(/^([A-Za-z0-9_-]{16,256})?$/, 'TELEGRAM_WEBHOOK_SECRET: 16–256 символів A-Z, a-z, 0-9, _ або -')
    .default(''),
}).superRefine((config, ctx) => {
  const requireValue = (path: 'TELEGRAM_BOT_TOKEN' | 'TELEGRAM_WEBHOOK_SECRET', message: string) => {
    if (!config[path]) ctx.addIssue({ code: 'custom', path: [path], message });
  };
  const botMode = config.TELEGRAM_BOT_MODE;
  if (botMode !== 'mock') {
    requireValue('TELEGRAM_BOT_TOKEN', `обов'язковий при TELEGRAM_BOT_MODE=${botMode}`);
  }
  // ADR_009: з типовим іменем посилання могло б вести на чужого бота
  if (botMode !== 'mock' && !config.TELEGRAM_BOT_USERNAME) {
    ctx.addIssue({
      code: 'custom',
      path: ['TELEGRAM_BOT_USERNAME'],
      message: `при TELEGRAM_BOT_MODE=${botMode} вкажіть ім'я свого бота`,
    });
  }
  if (botMode === 'webhook') {
    requireValue('TELEGRAM_WEBHOOK_SECRET', "обов'язковий при TELEGRAM_BOT_MODE=webhook");
  }
  // Ключ має відповідати режиму: інакше можна випадково списати справжні гроші
  const mode = config.PAYMENT_GATEWAY_MODE;
  if (mode !== 'mock') {
    const kind = mode === 'sandbox' ? 'test' : 'live';
    if (!new RegExp(`^(sk|rk)_${kind}_`).test(config.PAYMENT_GATEWAY_SECRET)) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_GATEWAY_SECRET'],
        message: `при PAYMENT_GATEWAY_MODE=${mode} потрібен ключ sk_${kind}_...`,
      });
    }
    if (!config.PAYMENT_WEBHOOK_SECRET.startsWith('whsec_')) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_WEBHOOK_SECRET'],
        message: `при PAYMENT_GATEWAY_MODE=${mode} потрібен whsec_...`,
      });
    }
  }
  // Без секрету будь-хто міг би надіслати вигаданий contact і підтвердити чужий номер
  // У polling маршрут вебхука не реєструється, тож підробляти нічого
  if (config.NODE_ENV === 'production' && botMode === 'mock') {
    requireValue('TELEGRAM_WEBHOOK_SECRET', "обов'язковий при NODE_ENV=production");
  }
}).transform((config) => ({ ...config, TELEGRAM_BOT_USERNAME: config.TELEGRAM_BOT_USERNAME ?? MOCK_BOT_USERNAME }));

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i: { path: any[]; message: any; }) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    // eslint-disable-next-line no-console
    console.error(`Некоректна конфігурація середовища (.env):\n${lines.join('\n')}`);
    process.exit(1);
  }
  return parsed.data;
}

export const env: Env = loadEnv();

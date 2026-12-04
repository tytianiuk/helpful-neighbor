import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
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

  // Платіжний шлюз
  PAYMENT_GATEWAY_URL: z.string().url(),
  PAYMENT_GATEWAY_SECRET: z.string().min(1),
});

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

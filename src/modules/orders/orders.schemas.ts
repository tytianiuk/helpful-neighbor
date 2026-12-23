import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { REPORT_CONTENT_TYPES } from '../../shared/s3/reports.repository.js';

// Межі широти, які приймає Redis GEO
export const latitude = z.number().min(-85.05112878).max(85.05112878);
export const longitude = z.number().min(-180).max(180);

export const queryNumber = (schema: z.ZodNumber) => z.string().trim().min(1).transform(Number).pipe(schema);

export const createOrderSchema = z
  .object({
    category: z.enum(['PET_WALKING', 'DELIVERY', 'HOUSEHOLD']),
    description: z.string().trim().min(1).max(1000),
    reward_amount: z.number().int().positive().max(2_147_483_647), // копійки
    exact_address: z.string().trim().min(1).max(255),
    approx_lat: latitude,
    approx_lng: longitude,
  })
  .strict();

export const nearbyQuerySchema = z
  .object({
    lat: queryNumber(latitude),
    lng: queryNumber(longitude),
    radius: queryNumber(z.number().int().min(1).max(2000)).default(2000),
  })
  .strict();

export const listQuerySchema = z
  .object({
    role: z.enum(['customer', 'executor']).optional(),
    status: z.enum(['active', 'history']).optional(),
  })
  .strict();

export const orderParamsSchema = z.object({ id: z.guid().transform((id) => id.toLowerCase()) });

export const uploadUrlSchema = z.object({ content_type: z.enum(REPORT_CONTENT_TYPES) }).strict();

export const completeSchema = z.object({ s3_key: z.string().min(1).max(255) }).strict();

export const executorStatusSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ONLINE'), lat: latitude, lng: longitude }).strict(),
  z.object({ status: z.literal('OFFLINE'), lat: latitude.optional(), lng: longitude.optional() }).strict(),
]);

export const locationSchema = z.object({ lat: latitude, lng: longitude }).strict();

const idempotencyKeySchema = z.uuidv4('Заголовок Idempotency-Key (UUIDv4) обов\'язковий');

export function idempotencyKey(request: FastifyRequest): string {
  return idempotencyKeySchema.parse(request.headers['idempotency-key']).toLowerCase();
}

import { z } from 'zod';

export const openDisputeSchema = z.object({ reason: z.string().trim().min(1).max(1000) }).strict();

export const resolveDisputeSchema = z.object({ resolution: z.enum(['PAYOUT_EXECUTOR', 'REFUND_CUSTOMER']) }).strict();

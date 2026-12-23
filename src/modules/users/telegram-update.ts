import { z } from 'zod';
import { phoneVerificationService, type WebhookResult } from './phone-verification.service.js';

/** Лише потрібні поля Update; решта відкидається. */
const updateSchema = z.object({
  message: z.object({
    chat: z.object({ id: z.number().int(), type: z.string() }),
    from: z.object({ id: z.number().int() }),
    text: z.string().optional(),
    contact: z.object({ phone_number: z.string().max(32), user_id: z.number().int().optional() }).optional(),
  }),
});

/** Спільний обробник для вебхука й long polling (ADR_009). Збій сховища кидає виняток. */
export async function handleRawUpdate(raw: unknown): Promise<WebhookResult> {
  const update = updateSchema.safeParse(raw);
  return update.success ? phoneVerificationService.handleUpdate(update.data) : 'IGNORED';
}

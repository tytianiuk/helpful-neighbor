/** Розбір подій вебхука (формат Event Stripe; mock породжує ту саму форму). */
import { z } from 'zod';

export const CURRENCY = 'uah';

export type PaymentEventKind =
  | 'HOLD_SUCCEEDED'
  | 'HOLD_FAILED'
  | 'CAPTURE_SUCCEEDED'
  | 'REFUND_SUCCEEDED'
  | 'REFUND_FAILED';

const KINDS: Readonly<Record<string, PaymentEventKind>> = {
  'payment_intent.amount_capturable_updated': 'HOLD_SUCCEEDED',
  'checkout.session.expired': 'HOLD_FAILED',
  'payment_intent.succeeded': 'CAPTURE_SUCCEEDED',
  'payment_intent.canceled': 'REFUND_SUCCEEDED',
  'charge.refunded': 'REFUND_SUCCEEDED',
  'refund.failed': 'REFUND_FAILED',
};

export interface PaymentEvent {
  id: string;
  type: string;
  kind: PaymentEventKind;
  livemode: boolean;
  orderId: string;
  /** ID об'єкта шлюзу (PaymentIntent, сесія, списання чи повернення). */
  objectId: string;
  amount: number | undefined;
  currency: string | undefined;
}

const eventSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string(),
  livemode: z.boolean(),
  data: z.object({
    object: z.object({
      id: z.string().min(1).max(128),
      amount: z.number().int().optional(),
      amount_total: z.number().int().optional(),
      amount_refunded: z.number().int().optional(),
      currency: z.string().optional(),
      metadata: z.object({ order_id: z.guid() }),
    }),
  }),
});

/** null — подія не стосується саги (інший тип або об'єкт без metadata.order_id). */
export function parsePaymentEvent(body: unknown): PaymentEvent | null {
  const parsed = eventSchema.safeParse(body);
  if (!parsed.success) return null;
  const { id, type, livemode, data } = parsed.data;
  const kind = KINDS[type];
  if (!kind) return null;
  const { object } = data;
  return {
    id,
    type,
    kind,
    livemode,
    orderId: object.metadata.order_id.toLowerCase(),
    objectId: object.id,
    // charge.refunded приходить і для часткового повернення: порівнюється повернута сума
    amount: type === 'charge.refunded' ? object.amount_refunded : (object.amount ?? object.amount_total),
    currency: object.currency,
  };
}

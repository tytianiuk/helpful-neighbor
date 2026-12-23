/** Підпис вебхуків за схемою Stripe-Signature (ADR_013): `t=<unix>,v1=HMAC-SHA256(secret, "<t>.<тіло>")`. */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'stripe-signature';
export const SIGNATURE_TOLERANCE_SECONDS = 300;

const digest = (payload: Buffer, secret: string, timestamp: string): Buffer =>
  createHmac('sha256', secret).update(`${timestamp}.`).update(payload).digest();

export function signPayload(payload: Buffer, secret: string, now: number = Date.now()): string {
  const timestamp = String(Math.floor(now / 1_000));
  return `t=${timestamp},v1=${digest(payload, secret, timestamp).toString('hex')}`;
}

export function verifySignature(
  payload: Buffer,
  header: string | undefined,
  secret: string,
  now: number = Date.now(),
): boolean {
  if (!header || !secret) return false;
  const parts = header.split(',').map((part) => part.trim().split('=', 2) as [string, string?]);
  const timestamp = parts.find(([name]) => name === 't')?.[1];
  if (!timestamp || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / 1_000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const expected = digest(payload, secret, timestamp);
  // Під час ротації секрету Stripe надсилає кілька v1
  return parts.some(([name, value]) => {
    if (name !== 'v1' || !value || !/^[0-9a-f]{64}$/i.test(value)) return false;
    return timingSafeEqual(Buffer.from(value, 'hex'), expected);
  });
}

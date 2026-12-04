export const PHONE_E164_RE = /^\+[1-9]\d{7,14}$/;

/** Telegram віддає номер і без «+»; результат — E.164, той самий формат, що й у PATCH /me/profile. */
export function normalizePhone(raw: string): string | null {
  const compact = raw.replace(/[\s().-]/g, '');
  const phone = compact.startsWith('+') ? compact : `+${compact}`;
  return PHONE_E164_RE.test(phone) ? phone : null;
}

/** +380671234567 → +380*******67 */
export function maskPhone(phone: string): string {
  return `${phone.slice(0, 4)}${'*'.repeat(Math.max(phone.length - 6, 0))}${phone.slice(-2)}`;
}

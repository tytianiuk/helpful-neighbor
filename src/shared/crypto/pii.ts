import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError } from '../errors/app-error.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96 біт — рекомендована довжина IV для GCM
const AUTH_TAG_LENGTH = 16; // 128 біт
const KEY_LENGTH = 32; // 256 біт
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

// Ключ валідується в config/env.ts (64 hex-символи), тут лише перетворюємо у Buffer.
const ENCRYPTION_KEY = Buffer.from(env.PII_ENCRYPTION_KEY, 'hex');

if (ENCRYPTION_KEY.length !== KEY_LENGTH) {
  throw new Error('PII_ENCRYPTION_KEY має декодуватися рівно у 32 байти (AES-256)');
}

/**
 * Шифрує рядок алгоритмом AES-256-GCM.
 * Для кожного виклику генерується новий випадковий 12-байтовий IV.
 * Формат результату: `iv:authTag:ciphertext` (кожна частина — base64).
 */
export function encryptString(plaintext: string): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, ENCRYPTION_KEY, iv, { authTagLength: AUTH_TAG_LENGTH });

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [iv.toString('base64'), authTag.toString('base64'), ciphertext.toString('base64')].join(':');
}

function decryptionFailed(): AppError {
  // Свідомо без деталей: не розкриваємо причину збою назовні.
  return new AppError('INTERNAL_ERROR', 'Внутрішня помилка сервера');
}

/**
 * Розшифровує рядок формату `iv:authTag:ciphertext`.
 * Довжини IV та AuthTag перевіряються до розшифрування, а цілісність
 * (AuthTag) підтверджується під час `decipher.final()` — при підміні даних
 * кидається помилка і жодного відкритого тексту не повертається.
 */
export function decryptString(payload: string): string {
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw decryptionFailed();
  }

  const [ivB64, tagB64, dataB64] = parts as [string, string, string];
  if (!BASE64_RE.test(ivB64) || !BASE64_RE.test(tagB64) || !BASE64_RE.test(dataB64)) {
    throw decryptionFailed();
  }

  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const ciphertext = Buffer.from(dataB64, 'base64');

  if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH) {
    throw decryptionFailed();
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, ENCRYPTION_KEY, iv, { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    throw decryptionFailed();
  }
}

/** Шифрує рядок і повертає Buffer для запису у колонки BYTEA (`*_enc`). */
export function encryptToBuffer(plaintext: string): Buffer {
  return Buffer.from(encryptString(plaintext), 'utf8');
}

/** Розшифровує значення з колонки BYTEA (`*_enc`). */
export function decryptFromBuffer(stored: Buffer): string {
  return decryptString(stored.toString('utf8'));
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** SHA-256(google_sub + GOOGLE_SUB_HASH_PEPPER) — ключ пошуку акаунта (64 hex-символи). */
export function hashGoogleSub(googleSub: string): string {
  return sha256Hex(googleSub + env.GOOGLE_SUB_HASH_PEPPER);
}

/** SHA-256(session_token) — суфікс ключа `session:{token_hash}` у Redis. */
export function hashSessionToken(sessionToken: string): string {
  return sha256Hex(sessionToken);
}

/**
 * HMAC-SHA256(phone, PHONE_HASH_PEPPER) — детермінований ключ для перевірки унікальності номера
 * (64 hex-символи). Очікує номер у форматі E.164 (валідується zod у роуті).
 */
export function hashPhone(phone: string): string {
  return createHmac('sha256', env.PHONE_HASH_PEPPER).update(phone.trim(), 'utf8').digest('hex');
}

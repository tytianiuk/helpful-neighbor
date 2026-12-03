import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../errors/app-error.js';
import {
  decryptFromBuffer,
  decryptString,
  encryptString,
  encryptToBuffer,
  hashGoogleSub,
  hashPhone,
  hashSessionToken,
} from './pii.js';

function mutatePart(payload: string, index: 0 | 1 | 2, mutate: (buf: Buffer) => void): string {
  const parts = payload.split(':');
  const buf = Buffer.from(parts[index]!, 'base64');
  mutate(buf);
  parts[index] = buf.toString('base64');
  return parts.join(':');
}

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('Очікувалася помилка, але виклик завершився успішно');
}

function expectDecryptionFailure(payload: string): void {
  const err = catchError(() => decryptString(payload));
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe('INTERNAL_ERROR');
  expect((err as AppError).statusCode).toBe(500);
}

describe('AES-256-GCM (encryptString / decryptString)', () => {
  it('round-trip повертає вихідний текст', () => {
    const plain = 'вул. Політехнічна, 14, під\'їзд 2, кв. 48';
    expect(decryptString(encryptString(plain))).toBe(plain);
  });

  it('підтримує юнікод, емодзі та довгі рядки', () => {
    for (const plain of ['Олена Коваленко', '🏠 Київ — «центр»', 'x'.repeat(10_000)]) {
      expect(decryptString(encryptString(plain))).toBe(plain);
    }
  });

  it('підтримує порожній рядок', () => {
    expect(decryptString(encryptString(''))).toBe('');
  });

  it('формат зберігання: iv:authTag:ciphertext (base64), IV = 12 байт, AuthTag = 16 байт', () => {
    const parts = encryptString('+380671234567').split(':');
    expect(parts).toHaveLength(3);
    expect(Buffer.from(parts[0]!, 'base64')).toHaveLength(12);
    expect(Buffer.from(parts[1]!, 'base64')).toHaveLength(16);
    expect(Buffer.from(parts[2]!, 'base64').length).toBeGreaterThan(0);
  });

  it('шифротекст не містить відкритого тексту', () => {
    const plain = '+380671234567';
    expect(encryptString(plain)).not.toContain(plain);
    expect(encryptString(plain)).not.toContain(Buffer.from(plain).toString('base64'));
  });

  it('для того самого тексту генерує різні IV та шифротекст', () => {
    const a = encryptString('однаковий текст');
    const b = encryptString('однаковий текст');
    expect(a).not.toBe(b);
    expect(a.split(':')[0]).not.toBe(b.split(':')[0]);
  });

  it('унікальні IV на великій вибірці', () => {
    const ivs = new Set(Array.from({ length: 500 }, () => encryptString('x').split(':')[0]));
    expect(ivs.size).toBe(500);
  });

  it('відхиляє підміну шифротексту (AuthTag не збігається)', () => {
    const payload = encryptString('секретна адреса');
    expectDecryptionFailure(mutatePart(payload, 2, (b) => void (b[0] = b[0]! ^ 0xff)));
  });

  it('відхиляє підміну AuthTag', () => {
    const payload = encryptString('секретна адреса');
    expectDecryptionFailure(mutatePart(payload, 1, (b) => void (b[0] = b[0]! ^ 0x01)));
  });

  it('відхиляє підміну IV', () => {
    const payload = encryptString('секретна адреса');
    expectDecryptionFailure(mutatePart(payload, 0, (b) => void (b[0] = b[0]! ^ 0x01)));
  });

  it('відхиляє некоректний формат', () => {
    expectDecryptionFailure('');
    expectDecryptionFailure('abc');
    expectDecryptionFailure('a:b');
    expectDecryptionFailure('a:b:c:d');
  });

  it('відхиляє не-base64 символи', () => {
    const [iv, tag] = encryptString('x').split(':');
    expectDecryptionFailure(`${iv}:${tag}:!!!не-base64!!!`);
  });

  it('відхиляє IV неправильної довжини', () => {
    const [, tag, data] = encryptString('x').split(':');
    expectDecryptionFailure(`${Buffer.alloc(8).toString('base64')}:${tag}:${data}`);
    expectDecryptionFailure(`${Buffer.alloc(16).toString('base64')}:${tag}:${data}`);
  });

  it('відхиляє AuthTag неправильної довжини (обрізаний тег)', () => {
    const [iv, , data] = encryptString('x').split(':');
    expectDecryptionFailure(`${iv}:${Buffer.alloc(8).toString('base64')}:${data}`);
  });

  it('повідомлення про помилку не розкриває деталей', () => {
    const err = catchError(() => decryptString('a:b:c')) as AppError;
    expect(err.message).toBe('Внутрішня помилка сервера');
    expect(err.details).toEqual({});
  });

  it('не розшифровує дані, зашифровані іншим ключем', async () => {
    const encrypted = encryptString('секрет');
    const originalKey = process.env.PII_ENCRYPTION_KEY;

    vi.resetModules();
    process.env.PII_ENCRYPTION_KEY = 'f'.repeat(64);
    try {
      const other = await import('./pii.js');
      expect(() => other.decryptString(encrypted)).toThrow();
    } finally {
      process.env.PII_ENCRYPTION_KEY = originalKey;
      vi.resetModules();
    }
  });
});

describe('Buffer-обгортки для колонок BYTEA', () => {
  it('encryptToBuffer / decryptFromBuffer — round-trip', () => {
    const buf = encryptToBuffer('м. Київ, вул. Політехнічна, 14');
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(decryptFromBuffer(buf)).toBe('м. Київ, вул. Політехнічна, 14');
  });

  it('вміст Buffer має формат iv:authTag:ciphertext', () => {
    expect(encryptToBuffer('x').toString('utf8').split(':')).toHaveLength(3);
  });

  it('відхиляє пошкоджений Buffer', () => {
    expect(() => decryptFromBuffer(Buffer.from('сміття', 'utf8'))).toThrow(AppError);
  });
});

describe('Хешування', () => {
  const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

  it('hashGoogleSub = SHA-256(google_sub + GOOGLE_SUB_HASH_PEPPER)', () => {
    const sub = '110248495921238986420';
    expect(hashGoogleSub(sub)).toBe(sha256(sub + process.env.GOOGLE_SUB_HASH_PEPPER));
  });

  it('hashGoogleSub детермінований, має 64 hex-символи й не містить sub', () => {
    const sub = '110248495921238986420';
    const hash = hashGoogleSub(sub);
    expect(hash).toBe(hashGoogleSub(sub));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(sub);
    expect(hashGoogleSub('інший-sub')).not.toBe(hash);
  });

  it('hashSessionToken = SHA-256(session_token) без перця', () => {
    const token = 'sec_abc123';
    expect(hashSessionToken(token)).toBe(sha256(token));
    expect(hashSessionToken(token)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('хеш сесії відрізняється від хешу Google sub для того самого входу', () => {
    expect(hashSessionToken('same')).not.toBe(hashGoogleSub('same'));
  });
});

describe('hashPhone', () => {
  const hmac = (s: string) =>
    createHmac('sha256', process.env.PHONE_HASH_PEPPER!).update(s, 'utf8').digest('hex');

  it('= HMAC-SHA256(phone, PHONE_HASH_PEPPER)', () => {
    expect(hashPhone('+380671234567')).toBe(hmac('+380671234567'));
  });

  it('детермінований, 64 hex-символи, не містить номера', () => {
    const hash = hashPhone('+380671234567');
    expect(hash).toBe(hashPhone('+380671234567'));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain('380671234567');
    expect(hashPhone('+380931112233')).not.toBe(hash);
  });

  it('не збігається з простим SHA-256 і з хешем Google sub', () => {
    const plainSha = createHash('sha256').update('+380671234567', 'utf8').digest('hex');
    expect(hashPhone('+380671234567')).not.toBe(plainSha);
    expect(hashPhone('+380671234567')).not.toBe(hashGoogleSub('+380671234567'));
  });

  it('ігнорує пробіли по краях', () => {
    expect(hashPhone('  +380671234567 ')).toBe(hashPhone('+380671234567'));
  });
});

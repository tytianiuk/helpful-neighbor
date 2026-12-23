import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore } from '../auth/session-store';
import { apiError, mockFetch, signIn } from '../test/helpers';
import { uploadToStorage } from './endpoints';
import { ApiError, errorMessage, isRetryable, NetworkError, RetryableError } from './errors';
import { request } from './http';

beforeEach(() => signIn());
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStore.clear();
});

describe('HTTP-клієнт', () => {
  it('розбирає єдиний формат помилок', async () => {
    mockFetch(() => apiError(409, 'ACTIVE_DISPUTE_EXISTS'));
    await expect(request('DELETE', '/me')).rejects.toMatchObject({ status: 409, code: 'ACTIVE_DISPUTE_EXISTS' });
    expect(sessionStore.get()).not.toBeNull();
  });

  it('401 завершує сесію', async () => {
    mockFetch(() => apiError(401, 'UNAUTHORIZED'));
    await expect(request('GET', '/me')).rejects.toBeInstanceOf(ApiError);
    expect(sessionStore.get()).toBeNull();
  });

  it('відповідь 401 на старий токен не чіпає нову сесію', async () => {
    mockFetch(() => {
      signIn(undefined, 'sec_new');
      return apiError(401, 'UNAUTHORIZED');
    });
    await expect(request('GET', '/me')).rejects.toBeInstanceOf(ApiError);
    expect(sessionStore.get()?.token).toBe('sec_new');
  });

  it('обрив — NetworkError; 204 — без тіла', async () => {
    mockFetch(() => 'network-error');
    await expect(request('GET', '/me')).rejects.toBeInstanceOf(NetworkError);
    mockFetch(() => ({ status: 204 }));
    await expect(request('POST', '/auth/logout')).resolves.toBeUndefined();
  });

  it('визначає, що можна повторити', () => {
    expect(isRetryable(new NetworkError())).toBe(true);
    expect(isRetryable(new ApiError(503, 'INTERNAL_ERROR', ''))).toBe(true);
    expect(isRetryable(new ApiError(400, 'VALIDATION_ERROR', ''))).toBe(false);
    expect(errorMessage(new ApiError(429, 'RATE_LIMITED', 'Забагато', { retry_after: 30 }))).toBe('Забагато (через 30 с)');
  });

  it('PUT у S3: 403 можна повторити, 400 — ні; Authorization не надсилається', async () => {
    const calls = mockFetch(() => ({ status: 403 }));
    await expect(uploadToStorage('http://s3.test/a', new ArrayBuffer(1), 'image/jpeg')).rejects.toBeInstanceOf(RetryableError);
    expect(calls[0]!.headers.Authorization).toBeUndefined();
    mockFetch(() => ({ status: 400 }));
    await expect(uploadToStorage('http://s3.test/a', new ArrayBuffer(1), 'image/jpeg')).rejects.toBeInstanceOf(ApiError);
  });
});

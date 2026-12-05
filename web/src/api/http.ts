import { sessionStore } from '../auth/session-store';
import { API_BASE } from '../config';
import { ApiError, NetworkError } from './errors';

export interface RequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  /** false — без Authorization (вхід, mock-вебхук). */
  auth?: boolean;
  timeoutMs?: number;
}

export async function request<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  { body, idempotencyKey, auth = true, timeoutMs = 15_000 }: RequestOptions = {},
): Promise<T> {
  const token = auth ? sessionStore.get()?.token : undefined;
  const headers: Record<string, string> = {};
  // Fastify відхиляє порожнє тіло з Content-Type: application/json
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  let response: Response;
  let text: string;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch {
    throw new NetworkError();
  }

  const data = parse(text);
  if (response.ok) return data as T;

  const error = (data as { error?: { code?: string; message?: string; details?: Record<string, unknown> } })?.error;
  // Відповідь на старий токен не повинна завершувати вже нову сесію
  if (response.status === 401 && token && sessionStore.get()?.token === token) sessionStore.clear();
  throw new ApiError(
    response.status,
    error?.code ?? 'INTERNAL_ERROR',
    error?.message ?? `Помилка сервера (${response.status})`,
    error?.details ?? {},
  );
}

function parse(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

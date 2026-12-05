import { vi } from 'vitest';
import { sessionStore } from '../auth/session-store';

export interface Call {
  method: string;
  /** Шлях без /api/v1; для S3 — повний URL. */
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export type Reply = { status?: number; body?: unknown } | 'network-error';

export const apiError = (status: number, code: string, details: Record<string, unknown> = {}): Reply => ({
  status,
  body: { error: { code, message: code, details } },
});

/** Підміняє fetch; handler вирішує, що «відповів» сервер. */
export function mockFetch(handler: (call: Call) => Reply | Promise<Reply>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? 'GET',
      path: url.replace('http://api.test/api/v1', ''),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    };
    calls.push(call);
    const reply = await handler(call);
    if (reply === 'network-error') throw new TypeError('Failed to fetch');
    const status = reply.status ?? 200;
    const text = status === 204 || reply.body === undefined ? null : JSON.stringify(reply.body);
    return new Response(text, { status });
  });
  return calls;
}

export const USER = '550e8400-e29b-41d4-a716-446655440000';

export function signIn(userGuid = USER, token = 'sec_test'): void {
  sessionStore.start({
    session_token: token,
    expires_in: 3600,
    user: { user_guid: userGuid, can_execute: true, is_moderator: false },
  });
}

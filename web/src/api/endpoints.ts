import { ApiError, NetworkError, RetryableError } from './errors';
import { request } from './http';
import type {
  AdminDispute,
  CreatedOrder,
  CreateOrderInput,
  DataExport,
  Dispute,
  DisputeResolution,
  LoginResult,
  NearbyOrder,
  Order,
  Profile,
  ProfilePatch,
  TelegramLink,
} from './types';

export const authApi = {
  google: (idToken: string) => request<LoginResult>('POST', '/auth/google', { body: { id_token: idToken }, auth: false }),
  logout: () => request<void>('POST', '/auth/logout'),
};

export const meApi = {
  get: () => request<Profile>('GET', '/me'),
  update: (patch: ProfilePatch) => request<Profile>('PATCH', '/me/profile', { body: patch }),
  export: () => request<DataExport>('GET', '/me/export'),
  telegramLink: () => request<TelegramLink>('POST', '/me/phone/telegram-link'),
  remove: () => request<void>('DELETE', '/me'),
  /** Лише для TELEGRAM_BOT_MODE=mock: імітація оновлення від бота. */
  mockTelegramUpdate: (message: Record<string, unknown>) =>
    request<{ ok: boolean; result?: string }>('POST', '/webhooks/telegram', { body: { message }, auth: false }),
};

export const executorApi = {
  online: (lat: number, lng: number) =>
    request<{ status: 'ONLINE'; ttl_seconds: number }>('PUT', '/executor/status', {
      body: { status: 'ONLINE', lat, lng },
    }),
  offline: () => request<{ status: 'OFFLINE' }>('PUT', '/executor/status', { body: { status: 'OFFLINE' } }),
  location: (lat: number, lng: number) => request<void>('POST', '/executor/location', { body: { lat, lng } }),
};

export const ordersApi = {
  create: (input: CreateOrderInput, idempotencyKey: string) =>
    request<CreatedOrder>('POST', '/orders', { body: input, idempotencyKey }),
  list: (role: 'customer' | 'executor', status: 'active' | 'history') =>
    request<{ items: Order[] }>('GET', `/orders?role=${role}&status=${status}`),
  get: (id: string) => request<Order>('GET', `/orders/${id}`),
  /** Лише для PAYMENT_GATEWAY_MODE=mock: імітація сторінки оплати. */
  mockPayment: (id: string, outcome: 'succeeded' | 'failed') =>
    request<{ id: string; status: Order['status'] }>('POST', `/orders/${id}/mock-payment`, { body: { outcome } }),
  nearby: (lat: number, lng: number) =>
    request<{ items: NearbyOrder[] }>('GET', `/orders/nearby?lat=${lat}&lng=${lng}&radius=2000`),

  // Переходи FSM. Викликаються лише через офлайн-чергу (offline/queue.ts).
  accept: (id: string, key: string) => request<Order>('POST', `/orders/${id}/accept`, { idempotencyKey: key }),
  start: (id: string, key: string) => request<unknown>('POST', `/orders/${id}/start`, { idempotencyKey: key }),
  confirm: (id: string, key: string) => request<unknown>('POST', `/orders/${id}/confirm`, { idempotencyKey: key }),
  cancel: (id: string, key: string) => request<unknown>('POST', `/orders/${id}/cancel`, { idempotencyKey: key }),
  dispute: (id: string, reason: string, key: string) =>
    request<unknown>('POST', `/orders/${id}/dispute`, { body: { reason }, idempotencyKey: key }),
  uploadUrl: (id: string, contentType: string) =>
    request<{ upload_url: string; s3_key: string; expires_in: number }>('POST', `/orders/${id}/upload-url`, {
      body: { content_type: contentType },
    }),
  complete: (id: string, s3Key: string, key: string) =>
    request<unknown>('POST', `/orders/${id}/complete`, { body: { s3_key: s3Key }, idempotencyKey: key }),
};

export const geoApi = {
  /** Підказка адреси для обраної точки (ADR_014). Координати лишаються тільки в пам'яті. */
  reverse: (lat: number, lng: number) =>
    request<{ address: string | null }>('GET', `/geo/reverse?lat=${lat}&lng=${lng}`, { timeoutMs: 5_000 }),
};

export const disputesApi = {
  get: (id: string) => request<Dispute>('GET', `/disputes/${id}`),
  listOpen: () => request<{ items: AdminDispute[] }>('GET', '/admin/disputes'),
  resolve: (id: string, resolution: DisputeResolution, idempotencyKey: string) =>
    request<unknown>('POST', `/admin/disputes/${id}/resolve`, { body: { resolution }, idempotencyKey }),
};

/** Прямий PUT у S3 за Presigned URL (ADR_005). Content-Type має збігатися з підписаним. */
export async function uploadToStorage(url: string, body: ArrayBuffer, contentType: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body,
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new NetworkError('Не вдалося завантажити фото');
  }
  if (response.ok) return;
  // 403 — посилання спливло: наступна спроба візьме нове
  if (response.status === 403 || response.status === 408 || response.status === 429 || response.status >= 500) {
    throw new RetryableError(`Сховище тимчасово відхилило фото (${response.status})`);
  }
  throw new ApiError(response.status, 'VALIDATION_ERROR', 'Сховище відхилило фото');
}

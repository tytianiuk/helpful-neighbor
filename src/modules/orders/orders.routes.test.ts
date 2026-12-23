import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { orders, presence, findSession } = vi.hoisted(() => ({
  orders: {
    create: vi.fn(),
    list: vi.fn(),
    getById: vi.fn(),
    findNearby: vi.fn(),
    accept: vi.fn(),
    start: vi.fn(),
    createUploadUrl: vi.fn(),
    complete: vi.fn(),
    confirm: vi.fn(),
    cancel: vi.fn(),
  },
  presence: { goOnline: vi.fn(), goOffline: vi.fn(), updateLocation: vi.fn() },
  findSession: vi.fn(),
}));

vi.mock('./orders.service.js', () => ({ ordersService: orders }));
vi.mock('./presence.service.js', () => ({ presenceService: presence }));
vi.mock('../auth/session.repository.js', () => ({ sessionRepository: { find: findSession } }));
// requireRole звіряється з БД, коли в сесії can_execute = false
vi.mock('../users/users.repository.js', () => ({ usersRepository: { findUserById: vi.fn() } }));

import { registerErrorHandler } from '../../shared/errors/app-error.js';
import { registerAuthContext } from '../auth/auth.middleware.js';
import { executorRoutes } from './executor.routes.js';
import { ordersRoutes } from './orders.routes.js';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const ORDER = 'a1b2c3d4-e5f6-4890-abcd-ef1234567890';
const KEY = '9b2f6c1e-3f4a-4c8b-9d2e-1a2b3c4d5e6f';
const AUTH = { authorization: 'Bearer token' };
const WITH_KEY = { ...AUTH, 'idempotency-key': KEY };

const NEW_ORDER = {
  category: 'DELIVERY',
  description: 'Купити воду',
  reward_amount: 15_000,
  exact_address: 'вул. Політехнічна, 14',
  approx_lat: 50.451,
  approx_lng: 30.521,
};

describe('HTTP: orders + executor', () => {
  let app: FastifyInstance;
  const session = (canExecute: boolean) =>
    findSession.mockResolvedValue({ userGuid: USER, canExecute, isModerator: false });

  beforeEach(async () => {
    vi.clearAllMocks();
    session(true);
    app = Fastify();
    registerErrorHandler(app);
    registerAuthContext(app);
    await app.register(executorRoutes, { prefix: '/api/v1' });
    await app.register(ordersRoutes, { prefix: '/api/v1' });
  });

  afterEach(async () => {
    await app.close();
  });

  it('401 без токена', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/orders' });
    expect(res.statusCode).toBe(401);
  });

  it('POST /orders: 201 і передача ключа та тіла в сервіс', async () => {
    orders.create.mockResolvedValue({ id: ORDER, status: 'SEARCHING' });
    const res = await app.inject({ method: 'POST', url: '/api/v1/orders', headers: WITH_KEY, payload: NEW_ORDER });

    expect(res.statusCode).toBe(201);
    expect(orders.create).toHaveBeenCalledWith(USER, KEY, NEW_ORDER);
  });

  it.each([
    ['дробова сума', { reward_amount: 150.5 }],
    ['від\'ємна сума', { reward_amount: -1 }],
    ['невідома категорія', { category: 'OTHER' }],
    ['зайве поле', { status: 'SEARCHING' }],
  ])('POST /orders: 400 — %s', async (_name, patch) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/orders',
      headers: WITH_KEY,
      payload: { ...NEW_ORDER, ...patch },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(orders.create).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/api/v1/orders'],
    ['POST', `/api/v1/orders/${ORDER}/accept`],
    ['POST', `/api/v1/orders/${ORDER}/start`],
    ['POST', `/api/v1/orders/${ORDER}/complete`],
    ['POST', `/api/v1/orders/${ORDER}/confirm`],
    ['POST', `/api/v1/orders/${ORDER}/cancel`],
  ] as const)('%s %s: 400 без Idempotency-Key або з не-UUIDv4', async (method, url) => {
    for (const headers of [AUTH, { ...AUTH, 'idempotency-key': 'abc' }]) {
      const res = await app.inject({ method, url, headers });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it.each(['start', 'confirm', 'cancel'] as const)('POST /orders/:id/%s викликає відповідний сценарій', async (action) => {
    orders[action].mockResolvedValue({ id: ORDER });
    const res = await app.inject({ method: 'POST', url: `/api/v1/orders/${ORDER}/${action}`, headers: WITH_KEY });

    expect(res.statusCode).toBe(200);
    expect(orders[action]).toHaveBeenCalledWith(USER, KEY, ORDER);
  });

  it('GET /orders/nearby: radius за замовчуванням 2000, понад 2000 — 400', async () => {
    orders.findNearby.mockResolvedValue({ items: [] });

    const ok = await app.inject({ method: 'GET', url: '/api/v1/orders/nearby?lat=50.45&lng=30.52', headers: AUTH });
    expect(ok.statusCode).toBe(200);
    expect(orders.findNearby).toHaveBeenCalledWith(USER, { lat: 50.45, lng: 30.52, radius: 2000 });

    const far = await app.inject({
      method: 'GET',
      url: '/api/v1/orders/nearby?lat=50.45&lng=30.52&radius=5000',
      headers: AUTH,
    });
    expect(far.statusCode).toBe(400);
  });

  it.each([
    ['GET', '/api/v1/orders/nearby?lat=50.45&lng=30.52'],
    ['POST', `/api/v1/orders/${ORDER}/accept`],
    ['PUT', '/api/v1/executor/status'],
    ['POST', '/api/v1/executor/location'],
  ] as const)('%s %s: 422 для неверифікованого виконавця', async (method, url) => {
    session(false);
    const res = await app.inject({ method, url, headers: WITH_KEY });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('EXECUTOR_NOT_VERIFIED');
  });

  it('executor: ONLINE вимагає координати, location повертає 204', async () => {
    const noCoords = await app.inject({
      method: 'PUT',
      url: '/api/v1/executor/status',
      headers: AUTH,
      payload: { status: 'ONLINE' },
    });
    expect(noCoords.statusCode).toBe(400);

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/executor/location',
      headers: AUTH,
      payload: { lat: 50.45, lng: 30.52 },
    });
    expect(res.statusCode).toBe(204);
    expect(presence.updateLocation).toHaveBeenCalledWith(USER, 50.45, 30.52);
  });

  it('upload-url: приймає лише image/jpeg та image/webp', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/orders/${ORDER}/upload-url`,
      headers: AUTH,
      payload: { content_type: 'image/png' },
    });
    expect(res.statusCode).toBe(400);
    expect(orders.createUploadUrl).not.toHaveBeenCalled();
  });

  it('GET /orders/:id: 400 на некоректний ідентифікатор', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/orders/123', headers: AUTH });
    expect(res.statusCode).toBe(400);
  });
});

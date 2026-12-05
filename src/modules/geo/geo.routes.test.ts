import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { findSession, hit, reverse } = vi.hoisted(() => ({ findSession: vi.fn(), hit: vi.fn(), reverse: vi.fn() }));

vi.mock('../auth/session.repository.js', () => ({ sessionRepository: { find: findSession } }));
vi.mock('../users/users.repository.js', () => ({ usersRepository: { findUserById: vi.fn() } }));
vi.mock('../../shared/redis/rate-limit.js', () => ({ hitFixedWindow: hit }));
vi.mock('./nominatim.client.js', () => ({
  NominatimClient: class {},
  nominatimClient: { enabled: true, reverse },
}));

import { registerErrorHandler } from '../../shared/errors/app-error.js';
import { registerAuthContext } from '../auth/auth.middleware.js';
import { geoRoutes } from './geo.routes.js';

const USER = '550e8400-e29b-41d4-a716-446655440000';
const AUTH = { authorization: 'Bearer token' };

describe('HTTP: GET /geo/reverse', () => {
  let app: FastifyInstance;
  const get = (query: string, headers: Record<string, string> = AUTH) =>
    app.inject({ method: 'GET', url: `/api/v1/geo/reverse${query}`, headers });

  beforeEach(async () => {
    vi.clearAllMocks();
    findSession.mockResolvedValue({ userGuid: USER, canExecute: false, isModerator: false });
    hit.mockResolvedValue({ count: 1, retryAfter: 600 });
    reverse.mockResolvedValue('вулиця Хрещатик, 22, Київ');
    app = Fastify();
    registerErrorHandler(app);
    registerAuthContext(app);
    await app.register(geoRoutes, { prefix: '/api/v1' });
  });
  afterEach(() => app.close());

  it('повертає адресу без кешування; ліміти — за ключами з data-model.md', async () => {
    const res = await get('?lat=50.4501&lng=30.5234');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ address: 'вулиця Хрещатик, 22, Київ' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(reverse).toHaveBeenCalledWith(50.4501, 30.5234);
    expect(hit.mock.calls).toEqual([
      [`ratelimit:geo_reverse:${USER}`, 600],
      ['ratelimit:geo_upstream', 1],
    ]);
  });

  it('без сесії — 401', async () => {
    const res = await get('?lat=50&lng=30', {});
    expect(res.statusCode).toBe(401);
    expect(reverse).not.toHaveBeenCalled();
  });

  it.each(['', '?lat=50', '?lat=abc&lng=30', '?lat=89&lng=30', '?lat=50&lng=181'])(
    'некоректні координати «%s» — 400',
    async (query) => {
      const res = await get(query);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(reverse).not.toHaveBeenCalled();
    },
  );

  it('понад 30 запитів за вікно — 429 з retry_after', async () => {
    hit.mockResolvedValue({ count: 31, retryAfter: 42 });
    const res = await get('?lat=50&lng=30');
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toMatchObject({ code: 'RATE_LIMITED', details: { retry_after: 42 } });
    expect(reverse).not.toHaveBeenCalled();
  });
});

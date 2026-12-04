import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { authServiceMock, usersServiceMock, findSessionMock } = vi.hoisted(() => ({
  authServiceMock: { loginWithGoogle: vi.fn(), logout: vi.fn() },
  usersServiceMock: { getProfile: vi.fn(), updateProfile: vi.fn(), deleteAccount: vi.fn() },
  findSessionMock: vi.fn(),
}));

vi.mock('./auth.service.js', () => ({ authService: authServiceMock }));
vi.mock('../users/users.service.js', () => ({ usersService: usersServiceMock }));
vi.mock('./session.repository.js', () => ({ sessionRepository: { find: findSessionMock } }));

import { hashSessionToken } from '../../shared/crypto/pii.js';
import { AppError, registerErrorHandler } from '../../shared/errors/app-error.js';
import { registerAuthContext } from './auth.middleware.js';
import { authRoutes } from './auth.routes.js';
import { usersRoutes } from '../users/users.routes.js';

const USER_GUID = '550e8400-e29b-41d4-a716-446655440000';
const TOKEN = 'sec_' + 'cd'.repeat(32);
const TOKEN_HASH = hashSessionToken(TOKEN);
const AUTH = { authorization: `Bearer ${TOKEN}` };

const PROFILE = {
  user_guid: USER_GUID,
  full_name: 'Олена Коваленко',
  phone: '+380671234567',
  phone_verified: true,
  home_address: 'м. Київ, вул. Політехнічна, 14',
  can_execute: true,
  is_moderator: false,
};

async function buildTestApp(): Promise<FastifyInstance> {
  const app = Fastify();
  registerErrorHandler(app);
  registerAuthContext(app);
  await app.register(authRoutes, { prefix: '/api/v1' });
  await app.register(usersRoutes, { prefix: '/api/v1' });
  await app.ready();
  return app;
}

describe('HTTP: auth + users', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    findSessionMock.mockImplementation(async (hash: string) =>
      hash === TOKEN_HASH ? { userGuid: USER_GUID, canExecute: true, isModerator: false } : null,
    );
    app = await buildTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('POST /api/v1/auth/google', () => {
    it('200: повертає session_token, expires_in і user', async () => {
      const loginResult = {
        session_token: TOKEN,
        expires_in: 604_800,
        user: { user_guid: USER_GUID, can_execute: false, is_moderator: false },
      };
      authServiceMock.loginWithGoogle.mockResolvedValue(loginResult);

      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/google', payload: { id_token: 'eyJ...' } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(loginResult);
      expect(authServiceMock.loginWithGoogle).toHaveBeenCalledWith('eyJ...');
    });

    it('не вимагає Authorization', async () => {
      authServiceMock.loginWithGoogle.mockResolvedValue({});
      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/google', payload: { id_token: 'x' } });
      expect(res.statusCode).toBe(200);
    });

    it.each([
      ['без тіла', undefined],
      ['порожній об\'єкт', {}],
      ['порожній id_token', { id_token: '' }],
      ['id_token не рядок', { id_token: 123 }],
    ])('400 VALIDATION_ERROR: %s', async (_name, payload) => {
      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/google', payload: payload as never });

      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(authServiceMock.loginWithGoogle).not.toHaveBeenCalled();
    });

    it('401 UNAUTHORIZED у форматі помилок api-v1.md', async () => {
      authServiceMock.loginWithGoogle.mockRejectedValue(new AppError('UNAUTHORIZED', 'Недійсний Google ID Token'));

      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/google', payload: { id_token: 'bad' } });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({
        error: { code: 'UNAUTHORIZED', message: 'Недійсний Google ID Token', details: {} },
      });
    });

    it('500 INTERNAL_ERROR без витоку внутрішніх деталей', async () => {
      authServiceMock.loginWithGoogle.mockRejectedValue(new Error('password=secret at db.ts:42'));

      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/google', payload: { id_token: 'x' } });

      expect(res.statusCode).toBe(500);
      expect(res.json().error.code).toBe('INTERNAL_ERROR');
      expect(res.body).not.toContain('secret');
    });
  });

  describe('POST /api/v1/auth/logout', () => {
    it('204: видаляє сесію за хешем токена', async () => {
      authServiceMock.logout.mockResolvedValue(undefined);

      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: AUTH });

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      expect(authServiceMock.logout).toHaveBeenCalledWith(expect.any(String), TOKEN_HASH);
    });

    it('401 без токена і з невідомим токеном', async () => {
      const noAuth = await app.inject({ method: 'POST', url: '/api/v1/auth/logout' });
      expect(noAuth.statusCode).toBe(401);

      const unknown = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { authorization: 'Bearer sec_unknown' },
      });
      expect(unknown.statusCode).toBe(401);
      expect(authServiceMock.logout).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/v1/me', () => {
    it('200: повертає профіль із розшифрованими PII', async () => {
      usersServiceMock.getProfile.mockResolvedValue(PROFILE);

      const res = await app.inject({ method: 'GET', url: '/api/v1/me', headers: AUTH });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(PROFILE);
      expect(usersServiceMock.getProfile).toHaveBeenCalledWith(USER_GUID);
    });

    it('401 без автентифікації', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/me' });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('UNAUTHORIZED');
      expect(usersServiceMock.getProfile).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /api/v1/me/profile', () => {
    it('200: передає в сервіс user_guid, token_hash та провалідовані поля', async () => {
      usersServiceMock.updateProfile.mockResolvedValue(PROFILE);

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/me/profile',
        headers: AUTH,
        payload: {
          full_name: '  Олена Коваленко  ',
          phone: '+380671234567',
          home_address: 'м. Київ, вул. Політехнічна, 14',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(PROFILE);
      expect(usersServiceMock.updateProfile).toHaveBeenCalledWith(USER_GUID, TOKEN_HASH, {
        full_name: 'Олена Коваленко',
        phone: '+380671234567',
        home_address: 'м. Київ, вул. Політехнічна, 14',
      });
    });

    it('приймає часткове оновлення', async () => {
      usersServiceMock.updateProfile.mockResolvedValue(PROFILE);
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/me/profile',
        headers: AUTH,
        payload: { home_address: 'м. Львів, вул. Шевченка, 1' },
      });
      expect(res.statusCode).toBe(200);
      expect(usersServiceMock.updateProfile).toHaveBeenCalledWith(USER_GUID, TOKEN_HASH, {
        home_address: 'м. Львів, вул. Шевченка, 1',
      });
    });

    it.each([
      ['порожнє тіло {}', {}],
      ['телефон не в E.164', { phone: '0671234567' }],
      ['телефон із літерами', { phone: '+38067abc4567' }],
      ['порожнє full_name', { full_name: '   ' }],
      ['занадто довге full_name', { full_name: 'А'.repeat(121) }],
      ['занадто довга адреса', { home_address: 'a'.repeat(256) }],
      ['невідоме поле (strict)', { full_name: 'Олена', is_moderator: true }],
      ['спроба змінити can_execute', { can_execute: true }],
    ])('400 VALIDATION_ERROR: %s', async (_name, payload) => {
      const res = await app.inject({ method: 'PATCH', url: '/api/v1/me/profile', headers: AUTH, payload });

      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(usersServiceMock.updateProfile).not.toHaveBeenCalled();
    });

    it('409 PHONE_ALREADY_USED у форматі api-v1.md', async () => {
      usersServiceMock.updateProfile.mockRejectedValue(
        new AppError('PHONE_ALREADY_USED', 'Цей номер телефону вже підтверджено іншим акаунтом'),
      );

      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/me/profile',
        headers: AUTH,
        payload: { phone: '+380931112233' },
      });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        error: {
          code: 'PHONE_ALREADY_USED',
          message: 'Цей номер телефону вже підтверджено іншим акаунтом',
          details: {},
        },
      });
    });

    it('401 без автентифікації (валідація не виконується)', async () => {
      const res = await app.inject({ method: 'PATCH', url: '/api/v1/me/profile', payload: { full_name: 'X' } });
      expect(res.statusCode).toBe(401);
      expect(usersServiceMock.updateProfile).not.toHaveBeenCalled();
    });

    it('PATCH /api/v1/me не існує — шлях за spec це /me/profile', async () => {
      const res = await app.inject({ method: 'PATCH', url: '/api/v1/me', headers: AUTH, payload: { full_name: 'X' } });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    });
  });

  describe('DELETE /api/v1/me (GDPR)', () => {
    it('204: викликає видалення акаунта з user_guid та token_hash', async () => {
      usersServiceMock.deleteAccount.mockResolvedValue(undefined);

      const res = await app.inject({ method: 'DELETE', url: '/api/v1/me', headers: AUTH });

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
      expect(usersServiceMock.deleteAccount).toHaveBeenCalledWith(USER_GUID, TOKEN_HASH);
    });

    it('401 без автентифікації', async () => {
      const res = await app.inject({ method: 'DELETE', url: '/api/v1/me' });
      expect(res.statusCode).toBe(401);
      expect(usersServiceMock.deleteAccount).not.toHaveBeenCalled();
    });

    it('помилка сервісу відображається у форматі api-v1.md', async () => {
      usersServiceMock.deleteAccount.mockRejectedValue(new AppError('UNAUTHORIZED', 'Сесія недійсна'));

      const res = await app.inject({ method: 'DELETE', url: '/api/v1/me', headers: AUTH });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Сесія недійсна', details: {} } });
    });
  });
});
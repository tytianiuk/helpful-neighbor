import { beforeEach, describe, expect, it, vi } from 'vitest';

const { verifyIdToken, withTransactionMock, fakeClient, poolStub } = vi.hoisted(() => ({
  verifyIdToken: vi.fn(),
  withTransactionMock: vi.fn(),
  fakeClient: { query: vi.fn() },
  poolStub: { query: vi.fn() },
}));

vi.mock('google-auth-library', () => ({
  OAuth2Client: class {
    verifyIdToken = verifyIdToken;
  },
}));
vi.mock('../../shared/database/pool.js', () => ({
  pool: poolStub,
  withTransaction: withTransactionMock,
}));
vi.mock('./session.repository.js', () => ({
  SESSION_TTL_SECONDS: 604_800,
  SessionRepository: class {},
  sessionRepository: {},
}));

import { decryptFromBuffer, hashGoogleSub, hashSessionToken } from '../../shared/crypto/pii.js';
import type { UsersRepository, UserRow } from '../users/users.repository.js';
import { AuthService } from './auth.service.js';
import type { SessionRepository } from './session.repository.js';

const GOOGLE_SUB = '110248495921238986420';
const USER_GUID = '550e8400-e29b-41d4-a716-446655440000';

function userRow(over: Partial<UserRow> = {}): UserRow {
  return {
    user_guid: USER_GUID,
    can_execute: false,
    is_moderator: false,
    is_anonymized: false,
    created_at: new Date(),
    ...over,
  };
}

function googlePayload(payload: Record<string, unknown> | undefined) {
  verifyIdToken.mockResolvedValue({ getPayload: () => payload });
}

describe('AuthService', () => {
  let users: {
    findUserByGoogleSubHash: ReturnType<typeof vi.fn>;
    insertUser: ReturnType<typeof vi.fn>;
    insertPiiProfile: ReturnType<typeof vi.fn>;
  };
  let sessions: { create: ReturnType<typeof vi.fn>; delete: ReturnType<typeof vi.fn> };
  let service: AuthService;

  beforeEach(() => {
    vi.clearAllMocks();
    withTransactionMock.mockImplementation(async (fn: (c: unknown) => unknown) => fn(fakeClient));
    users = {
      findUserByGoogleSubHash: vi.fn(),
      insertUser: vi.fn(),
      insertPiiProfile: vi.fn().mockResolvedValue(undefined),
    };
    sessions = { create: vi.fn().mockResolvedValue(undefined), delete: vi.fn().mockResolvedValue(undefined) };
    service = new AuthService(users as unknown as UsersRepository, sessions as unknown as SessionRepository);
  });

  describe('loginWithGoogle — верифікація токена', () => {
    it('перевіряє ID Token з audience = GOOGLE_CLIENT_ID', async () => {
      googlePayload({ sub: GOOGLE_SUB, name: 'Олена' });
      users.findUserByGoogleSubHash.mockResolvedValue(userRow());

      await service.loginWithGoogle('google-id-token');

      expect(verifyIdToken).toHaveBeenCalledWith({
        idToken: 'google-id-token',
        audience: process.env.GOOGLE_CLIENT_ID,
      });
    });

    it('недійсний токен → UNAUTHORIZED, БД і Redis не чіпаються', async () => {
      verifyIdToken.mockRejectedValue(new Error('Token used too late'));

      await expect(service.loginWithGoogle('bad')).rejects.toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401 });
      expect(users.findUserByGoogleSubHash).not.toHaveBeenCalled();
      expect(sessions.create).not.toHaveBeenCalled();
    });

    it('порожній payload або відсутній sub → UNAUTHORIZED', async () => {
      googlePayload(undefined);
      await expect(service.loginWithGoogle('t')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      googlePayload({ name: 'Без sub' });
      await expect(service.loginWithGoogle('t')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });
  });

  describe('loginWithGoogle — наявний користувач', () => {
    it('шукає за SHA-256(sub + pepper) і не реєструє повторно', async () => {
      googlePayload({ sub: GOOGLE_SUB, name: 'Олена' });
      users.findUserByGoogleSubHash.mockResolvedValue(userRow({ can_execute: true }));

      const result = await service.loginWithGoogle('t');

      expect(users.findUserByGoogleSubHash).toHaveBeenCalledWith(hashGoogleSub(GOOGLE_SUB), poolStub);
      expect(withTransactionMock).not.toHaveBeenCalled();
      expect(users.insertUser).not.toHaveBeenCalled();
      expect(result.user).toEqual({ user_guid: USER_GUID, can_execute: true, is_moderator: false });
    });

    it('створює сесію: у Redis зберігається ХЕШ токена, клієнту віддається сам токен', async () => {
      googlePayload({ sub: GOOGLE_SUB });
      users.findUserByGoogleSubHash.mockResolvedValue(userRow({ can_execute: true, is_moderator: true }));

      const result = await service.loginWithGoogle('t');

      expect(result.session_token).toMatch(/^sec_[0-9a-f]{64}$/);
      expect(result.expires_in).toBe(604_800);

      const [tokenHash, data] = sessions.create.mock.calls[0]!;
      expect(tokenHash).toBe(hashSessionToken(result.session_token));
      expect(tokenHash).not.toBe(result.session_token);
      expect(tokenHash).not.toContain(result.session_token);
      expect(data).toEqual({ userGuid: USER_GUID, canExecute: true, isModerator: true });
    });

    it('кожен вхід видає унікальний токен', async () => {
      googlePayload({ sub: GOOGLE_SUB });
      users.findUserByGoogleSubHash.mockResolvedValue(userRow());

      const a = await service.loginWithGoogle('t');
      const b = await service.loginWithGoogle('t');
      expect(a.session_token).not.toBe(b.session_token);
    });
  });

  describe('loginWithGoogle — реєстрація', () => {
    beforeEach(() => {
      users.findUserByGoogleSubHash.mockResolvedValue(null);
      users.insertUser.mockResolvedValue(userRow());
    });

    it('створює users + pii_profiles в одній транзакції із зашифрованим ім\'ям', async () => {
      googlePayload({ sub: GOOGLE_SUB, name: 'Олена Коваленко', email: 'olena@example.com' });

      const result = await service.loginWithGoogle('t');

      expect(withTransactionMock).toHaveBeenCalledTimes(1);
      expect(users.insertUser).toHaveBeenCalledWith(fakeClient);

      const [input, db] = users.insertPiiProfile.mock.calls[0]!;
      expect(db).toBe(fakeClient);
      expect(input.userGuid).toBe(USER_GUID);
      expect(input.googleSubHash).toBe(hashGoogleSub(GOOGLE_SUB));
      expect(decryptFromBuffer(input.fullNameEnc)).toBe('Олена Коваленко');

      // sub та email не потрапляють у запис
      const serialized = JSON.stringify(input);
      expect(serialized).not.toContain(GOOGLE_SUB);
      expect(serialized).not.toContain('olena@example.com');

      expect(result.user.can_execute).toBe(false);
      expect(sessions.create).toHaveBeenCalledTimes(1);
    });

    it('якщо імені немає — використовує given_name, далі запасне «Користувач»', async () => {
      googlePayload({ sub: GOOGLE_SUB, given_name: 'Олена' });
      await service.loginWithGoogle('t');
      expect(decryptFromBuffer(users.insertPiiProfile.mock.calls[0]![0].fullNameEnc)).toBe('Олена');

      googlePayload({ sub: GOOGLE_SUB, name: '   ' });
      await service.loginWithGoogle('t');
      expect(decryptFromBuffer(users.insertPiiProfile.mock.calls[1]![0].fullNameEnc)).toBe('Користувач');
    });

    it('обрізає надто довге ім\'я до 120 символів', async () => {
      googlePayload({ sub: GOOGLE_SUB, name: 'А'.repeat(500) });
      await service.loginWithGoogle('t');
      expect(decryptFromBuffer(users.insertPiiProfile.mock.calls[0]![0].fullNameEnc)).toHaveLength(120);
    });

    it('гонитва (23505): повертає користувача, якого зареєстрував паралельний запит', async () => {
      googlePayload({ sub: GOOGLE_SUB, name: 'Олена' });
      const concurrent = userRow({ user_guid: '99887766-5544-3322-1100-ffeeddccbbaa' });
      users.findUserByGoogleSubHash.mockResolvedValueOnce(null).mockResolvedValueOnce(concurrent);
      withTransactionMock.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));

      const result = await service.loginWithGoogle('t');

      expect(result.user.user_guid).toBe(concurrent.user_guid);
      expect(users.findUserByGoogleSubHash).toHaveBeenCalledTimes(2);
      expect(sessions.create).toHaveBeenCalledTimes(1);
    });

    it('23505, але користувача так і не знайдено → помилка пробрасується', async () => {
      googlePayload({ sub: GOOGLE_SUB });
      const dup = Object.assign(new Error('duplicate key'), { code: '23505' });
      withTransactionMock.mockRejectedValueOnce(dup);

      await expect(service.loginWithGoogle('t')).rejects.toBe(dup);
      expect(sessions.create).not.toHaveBeenCalled();
    });

    it('інші помилки БД пробрасуються без повторного пошуку', async () => {
      googlePayload({ sub: GOOGLE_SUB });
      const boom = new Error('connection lost');
      withTransactionMock.mockRejectedValueOnce(boom);

      await expect(service.loginWithGoogle('t')).rejects.toBe(boom);
      expect(users.findUserByGoogleSubHash).toHaveBeenCalledTimes(1);
      expect(sessions.create).not.toHaveBeenCalled();
    });

    it('збій Redis при створенні сесії → помилка, токен не віддається', async () => {
      googlePayload({ sub: GOOGLE_SUB });
      sessions.create.mockRejectedValue(new Error('redis down'));

      await expect(service.loginWithGoogle('t')).rejects.toThrow('redis down');
    });
  });

  describe('logout', () => {
    it('видаляє ключ сесії за хешем токена', async () => {
      await service.logout('user-guid', 'hash-of-token');
      expect(sessions.delete).toHaveBeenCalledWith('hash-of-token');
    });
  });
});
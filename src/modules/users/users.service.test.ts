import { beforeEach, describe, expect, it, vi } from 'vitest';

const { fakeClient, withTransactionMock } = vi.hoisted(() => ({
  fakeClient: { query: vi.fn() },
  withTransactionMock: vi.fn(),
}));

vi.mock('../../shared/database/pool.js', () => ({
  pool: {},
  withTransaction: withTransactionMock,
}));
vi.mock('../auth/session.repository.js', () => ({
  SESSION_TTL_SECONDS: 604_800,
  SessionRepository: class {},
  sessionRepository: {},
}));

import { decryptFromBuffer, encryptToBuffer, hashPhone } from '../../shared/crypto/pii.js';
import { AppError } from '../../shared/errors/app-error.js';
import type { SessionRepository } from '../auth/session.repository.js';
import type { DisputesRepository } from '../disputes/disputes.repository.js';
import type { PresenceRepository } from '../orders/presence.repository.js';
import type {
  PiiProfileRow,
  UpdatePiiProfileInput,
  UserRow,
  UsersRepository,
} from './users.repository.js';
import type { RateLimitRepository } from './rate-limit.repository.js';
import { UsersService } from './users.service.js';

const USER_GUID = '550e8400-e29b-41d4-a716-446655440000';
const TOKEN_HASH = 'a'.repeat(64);
const PHONE = '+380671234567';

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

function profileRow(over: Partial<PiiProfileRow> = {}): PiiProfileRow {
  return {
    user_guid: USER_GUID,
    google_sub_hash: 'h'.repeat(64),
    full_name_enc: encryptToBuffer('Олена Коваленко'),
    phone_enc: encryptToBuffer(PHONE),
    phone_hash: hashPhone(PHONE),
    home_address_enc: encryptToBuffer('м. Київ, вул. Політехнічна, 14'),
    phone_verified: true,
    updated_at: new Date(),
    ...over,
  };
}

function applyPatch(base: PiiProfileRow, patch: UpdatePiiProfileInput): PiiProfileRow {
  return {
    ...base,
    full_name_enc: patch.fullNameEnc ?? base.full_name_enc,
    phone_enc: patch.phoneEnc ?? base.phone_enc,
    phone_hash: patch.phoneHash ?? base.phone_hash,
    home_address_enc: patch.homeAddressEnc ?? base.home_address_enc,
    phone_verified: patch.phoneVerified ?? base.phone_verified,
  };
}

function makeRepo() {
  return {
    isPhoneVerifiedByAnotherUser: vi.fn().mockResolvedValue(false),
    findUserById: vi.fn(),
    findPiiProfile: vi.fn(),
    updatePiiProfile: vi.fn(),
    setCanExecute: vi.fn(),
    deletePiiProfile: vi.fn(),
    wipeOrderPiiByCustomer: vi.fn(),
    markAnonymized: vi.fn(),
  };
}

function makeSessions() {
  return {
    updateCanExecute: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
  };
}

describe('UsersService', () => {
  let repo: ReturnType<typeof makeRepo>;
  let sessions: ReturnType<typeof makeSessions>;
  let service: UsersService;
  const presence = { setOffline: vi.fn() };
  const disputes = { redactReasonsByUser: vi.fn(), lockAndCheckOpenByParticipant: vi.fn() };
  const limits = { consumeProfileUpdate: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    withTransactionMock.mockImplementation(async (fn: (c: unknown) => unknown) => fn(fakeClient));
    repo = makeRepo();
    sessions = makeSessions();
    service = new UsersService(
      repo as unknown as UsersRepository,
      sessions as unknown as SessionRepository,
      disputes as unknown as DisputesRepository,
      presence as unknown as PresenceRepository,
      limits as unknown as RateLimitRepository,
    );
  });

  describe('getProfile', () => {
    it('повертає розшифровані власні PII', async () => {
      repo.findUserById.mockResolvedValue(userRow({ can_execute: true }));
      repo.findPiiProfile.mockResolvedValue(profileRow());

      expect(await service.getProfile(USER_GUID)).toEqual({
        user_guid: USER_GUID,
        full_name: 'Олена Коваленко',
        phone: PHONE,
        phone_verified: true,
        home_address: 'м. Київ, вул. Політехнічна, 14',
        can_execute: true,
        is_moderator: false,
      });
    });

    it('не віддає phone_hash у відповіді', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      repo.findPiiProfile.mockResolvedValue(profileRow());

      const dto = await service.getProfile(USER_GUID);
      expect(JSON.stringify(dto)).not.toContain(hashPhone(PHONE));
      expect(dto).not.toHaveProperty('phone_hash');
    });

    it('повертає null для порожніх phone та home_address', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      repo.findPiiProfile.mockResolvedValue(
        profileRow({ phone_enc: null, phone_hash: null, home_address_enc: null, phone_verified: false }),
      );

      const dto = await service.getProfile(USER_GUID);
      expect(dto.phone).toBeNull();
      expect(dto.home_address).toBeNull();
    });

    it('анонімізований користувач → UNAUTHORIZED', async () => {
      repo.findUserById.mockResolvedValue(userRow({ is_anonymized: true }));
      await expect(service.getProfile(USER_GUID)).rejects.toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401 });
      expect(repo.findPiiProfile).not.toHaveBeenCalled();
    });

    it('користувача немає → UNAUTHORIZED; профілю немає → NOT_FOUND', async () => {
      repo.findUserById.mockResolvedValue(null);
      await expect(service.getProfile(USER_GUID)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      repo.findUserById.mockResolvedValue(userRow());
      repo.findPiiProfile.mockResolvedValue(null);
      await expect(service.getProfile(USER_GUID)).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });
    });
  });

  describe('updateProfile', () => {
    beforeEach(() => {
      repo.updatePiiProfile.mockImplementation(async (_g: string, patch: UpdatePiiProfileInput) =>
        applyPatch(profileRow(), patch),
      );
    });

    it('перевищений ліміт → RATE_LIMITED ще до звернення до БД', async () => {
      limits.consumeProfileUpdate.mockRejectedValueOnce(
        new AppError('RATE_LIMITED', 'Забагато запитів', { retry_after: 60 }),
      );

      await expect(service.updateProfile(USER_GUID, TOKEN_HASH, { phone: '+380931112233' })).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        statusCode: 429,
        details: { retry_after: 60 },
      });
      expect(limits.consumeProfileUpdate).toHaveBeenCalledWith(USER_GUID);
      expect(withTransactionMock).not.toHaveBeenCalled();
      expect(repo.isPhoneVerifiedByAnotherUser).not.toHaveBeenCalled();
    });

    it('шифрує передані поля перед записом і не передає відкритий текст', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      repo.findPiiProfile.mockResolvedValue(profileRow());

      await service.updateProfile(USER_GUID, TOKEN_HASH, {
        full_name: 'Іван Петренко',
        home_address: 'м. Львів, вул. Шевченка, 1',
      });

      const patch = repo.updatePiiProfile.mock.calls[0]![1] as UpdatePiiProfileInput;
      expect(Buffer.isBuffer(patch.fullNameEnc)).toBe(true);
      expect(decryptFromBuffer(patch.fullNameEnc!)).toBe('Іван Петренко');
      expect(decryptFromBuffer(patch.homeAddressEnc!)).toBe('м. Львів, вул. Шевченка, 1');
      expect(patch.fullNameEnc!.toString('utf8')).not.toContain('Іван');
      expect(patch.phoneEnc).toBeUndefined();
      expect(patch.phoneHash).toBeUndefined();
    });

    it('блокує рядки користувача та профілю (FOR UPDATE) у межах транзакції', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      repo.findPiiProfile.mockResolvedValue(profileRow());

      await service.updateProfile(USER_GUID, TOKEN_HASH, { full_name: 'Нове Ім\'я' });

      expect(withTransactionMock).toHaveBeenCalledTimes(1);
      expect(repo.findUserById).toHaveBeenCalledWith(USER_GUID, fakeClient, true);
      expect(repo.findPiiProfile).toHaveBeenCalledWith(USER_GUID, fakeClient, true);
      expect(repo.updatePiiProfile).toHaveBeenCalledWith(USER_GUID, expect.anything(), fakeClient);
    });

    it('зміна телефону скидає phone_verified та can_execute і синхронізує сесію', async () => {
      repo.findUserById.mockResolvedValue(userRow({ can_execute: true }));
      repo.findPiiProfile.mockResolvedValue(profileRow());

      const dto = await service.updateProfile(USER_GUID, TOKEN_HASH, { phone: '+380931112233' });

      const patch = repo.updatePiiProfile.mock.calls[0]![1] as UpdatePiiProfileInput;
      expect(decryptFromBuffer(patch.phoneEnc!)).toBe('+380931112233');
      expect(patch.phoneVerified).toBe(false);
      expect(repo.setCanExecute).toHaveBeenCalledWith(USER_GUID, false, fakeClient);
      expect(sessions.updateCanExecute).toHaveBeenCalledWith(TOKEN_HASH, false);
      expect(dto.can_execute).toBe(false);
      expect(dto.phone).toBe('+380931112233');
      expect(dto.phone_verified).toBe(false);
    });

    it('зміна телефону зберігає phone_hash і перевіряє дублікат серед підтверджених (виключаючи себе)', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      repo.findPiiProfile.mockResolvedValue(profileRow());

      await service.updateProfile(USER_GUID, TOKEN_HASH, { phone: '+380931112233' });

      expect(repo.isPhoneVerifiedByAnotherUser).toHaveBeenCalledWith(
        hashPhone('+380931112233'),
        USER_GUID,
        fakeClient,
      );
      const patch = repo.updatePiiProfile.mock.calls[0]![1] as UpdatePiiProfileInput;
      expect(patch.phoneHash).toBe(hashPhone('+380931112233'));
    });

    it('номер уже підтверджено іншим акаунтом → 409 PHONE_ALREADY_USED, нічого не записується', async () => {
      repo.findUserById.mockResolvedValue(userRow({ can_execute: true }));
      repo.findPiiProfile.mockResolvedValue(profileRow());
      repo.isPhoneVerifiedByAnotherUser.mockResolvedValue(true);

      await expect(
        service.updateProfile(USER_GUID, TOKEN_HASH, { full_name: 'Нове', phone: '+380931112233' }),
      ).rejects.toMatchObject({ code: 'PHONE_ALREADY_USED', statusCode: 409 });

      expect(repo.updatePiiProfile).not.toHaveBeenCalled();
      expect(repo.setCanExecute).not.toHaveBeenCalled();
      expect(sessions.updateCanExecute).not.toHaveBeenCalled();
    });

    it('той самий телефон не скидає верифікацію і не запускає перевірку дубліката', async () => {
      repo.findUserById.mockResolvedValue(userRow({ can_execute: true }));
      repo.findPiiProfile.mockResolvedValue(profileRow());

      const dto = await service.updateProfile(USER_GUID, TOKEN_HASH, { phone: PHONE });

      const patch = repo.updatePiiProfile.mock.calls[0]![1] as UpdatePiiProfileInput;
      expect(patch.phoneEnc).toBeUndefined();
      expect(patch.phoneHash).toBeUndefined();
      expect(patch.phoneVerified).toBeUndefined();
      expect(repo.isPhoneVerifiedByAnotherUser).not.toHaveBeenCalled();
      expect(repo.setCanExecute).not.toHaveBeenCalled();
      expect(sessions.updateCanExecute).toHaveBeenCalledWith(TOKEN_HASH, true);
      expect(dto.can_execute).toBe(true);
    });

    it('не викликає setCanExecute, якщо can_execute уже false', async () => {
      repo.findUserById.mockResolvedValue(userRow({ can_execute: false }));
      repo.findPiiProfile.mockResolvedValue(profileRow({ phone_verified: false }));

      await service.updateProfile(USER_GUID, TOKEN_HASH, { phone: '+380931112233' });
      expect(repo.setCanExecute).not.toHaveBeenCalled();
    });

    it('сесія оновлюється лише після успішної транзакції', async () => {
      repo.findUserById.mockResolvedValue(userRow({ can_execute: true }));
      repo.findPiiProfile.mockResolvedValue(profileRow());
      withTransactionMock.mockRejectedValueOnce(new Error('db down'));

      await expect(service.updateProfile(USER_GUID, TOKEN_HASH, { phone: '+380931112233' })).rejects.toThrow('db down');
      expect(sessions.updateCanExecute).not.toHaveBeenCalled();
    });

    it('анонімізований користувач → UNAUTHORIZED, нічого не записується', async () => {
      repo.findUserById.mockResolvedValue(userRow({ is_anonymized: true }));

      await expect(service.updateProfile(USER_GUID, TOKEN_HASH, { full_name: 'X' })).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(repo.updatePiiProfile).not.toHaveBeenCalled();
      expect(sessions.updateCanExecute).not.toHaveBeenCalled();
    });

    it('профілю немає → NOT_FOUND', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      repo.findPiiProfile.mockResolvedValue(null);

      await expect(service.updateProfile(USER_GUID, TOKEN_HASH, { full_name: 'X' })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });
  });

  describe('markPhoneVerified', () => {
    const NEW_PHONE = '+380501112233';

    beforeEach(() => {
      repo.findUserById.mockResolvedValue(userRow());
      repo.findPiiProfile.mockResolvedValue(profileRow({ phone_verified: false }));
    });

    it('шифрує номер, пише phone_hash, phone_verified та can_execute в одній транзакції', async () => {
      await service.markPhoneVerified(USER_GUID, NEW_PHONE);

      const [guid, patch, client] = repo.updatePiiProfile.mock.calls[0]!;
      expect(guid).toBe(USER_GUID);
      expect(client).toBe(fakeClient);
      expect(patch).toMatchObject({ phoneHash: hashPhone(NEW_PHONE), phoneVerified: true });
      expect(patch.phoneEnc.toString('utf8')).not.toContain(NEW_PHONE);
      expect(decryptFromBuffer(patch.phoneEnc)).toBe(NEW_PHONE);
      expect(repo.setCanExecute).toHaveBeenCalledWith(USER_GUID, true, fakeClient);
    });

    it('анонімізований акаунт → UNAUTHORIZED без змін', async () => {
      repo.findUserById.mockResolvedValue(userRow({ is_anonymized: true }));

      await expect(service.markPhoneVerified(USER_GUID, NEW_PHONE)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(repo.updatePiiProfile).not.toHaveBeenCalled();
    });

    it('без профілю → NOT_FOUND', async () => {
      repo.findPiiProfile.mockResolvedValue(null);

      await expect(service.markPhoneVerified(USER_GUID, NEW_PHONE)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(repo.setCanExecute).not.toHaveBeenCalled();
    });

    it('конфлікт унікального індексу (23505) → 409 PHONE_ALREADY_USED', async () => {
      repo.updatePiiProfile.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }));

      await expect(service.markPhoneVerified(USER_GUID, NEW_PHONE)).rejects.toMatchObject({
        code: 'PHONE_ALREADY_USED',
        statusCode: 409,
      });
      expect(repo.setCanExecute).not.toHaveBeenCalled();
    });

    it('інші помилки БД не маскуються під PHONE_ALREADY_USED', async () => {
      repo.updatePiiProfile.mockRejectedValue(new Error('connection lost'));

      await expect(service.markPhoneVerified(USER_GUID, NEW_PHONE)).rejects.toThrow('connection lost');
    });
  });

  describe('deleteAccount (GDPR)', () => {
    it('виконує всі кроки в одній транзакції, потім видаляє сесію', async () => {
      const calls: string[] = [];
      repo.findUserById.mockImplementation(async () => (calls.push('findUser'), userRow()));
      repo.deletePiiProfile.mockImplementation(async () => (calls.push('deletePii'), 1));
      repo.wipeOrderPiiByCustomer.mockImplementation(async () => (calls.push('wipeOrderPii'), 2));
      repo.markAnonymized.mockImplementation(async () => void calls.push('anonymize'));
      disputes.lockAndCheckOpenByParticipant.mockImplementation(async () => (calls.push('checkDisputes'), false));
      disputes.redactReasonsByUser.mockImplementation(async () => (calls.push('redactDisputes'), 1));
      withTransactionMock.mockImplementation(async (fn: (c: unknown) => unknown) => {
        calls.push('BEGIN');
        const result = await fn(fakeClient);
        calls.push('COMMIT');
        return result;
      });
      sessions.delete.mockImplementation(async () => void calls.push('deleteSession'));
      presence.setOffline.mockImplementation(async () => void calls.push('removeGeo'));

      await service.deleteAccount(USER_GUID, TOKEN_HASH);

      expect(calls).toEqual(['BEGIN', 'checkDisputes', 'findUser', 'deletePii', 'wipeOrderPii', 'redactDisputes', 'anonymize', 'COMMIT', 'removeGeo', 'deleteSession']);
      expect(withTransactionMock).toHaveBeenCalledTimes(1);
      expect(repo.findUserById).toHaveBeenCalledWith(USER_GUID, fakeClient, true);
      expect(repo.deletePiiProfile).toHaveBeenCalledWith(USER_GUID, fakeClient);
      expect(repo.wipeOrderPiiByCustomer).toHaveBeenCalledWith(USER_GUID, fakeClient);
      expect(repo.markAnonymized).toHaveBeenCalledWith(USER_GUID, fakeClient);
      expect(disputes.redactReasonsByUser).toHaveBeenCalledWith(USER_GUID, fakeClient);
      expect(sessions.delete).toHaveBeenCalledWith(TOKEN_HASH);
      expect(presence.setOffline).toHaveBeenCalledWith(USER_GUID);
    });

    it('відкритий спір: 409 ACTIVE_DISPUTE_EXISTS без змін і без видалення сесії', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      disputes.lockAndCheckOpenByParticipant.mockResolvedValueOnce(true);

      await expect(service.deleteAccount(USER_GUID, TOKEN_HASH)).rejects.toMatchObject({
        code: 'ACTIVE_DISPUTE_EXISTS',
        statusCode: 409,
      });
      expect(repo.deletePiiProfile).not.toHaveBeenCalled();
      expect(repo.wipeOrderPiiByCustomer).not.toHaveBeenCalled();
      expect(disputes.redactReasonsByUser).not.toHaveBeenCalled();
      expect(repo.markAnonymized).not.toHaveBeenCalled();
      expect(sessions.delete).not.toHaveBeenCalled();
      expect(presence.setOffline).not.toHaveBeenCalled();
    });

    it('збій транзакції: сесія не видаляється, помилка пробрасується', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      repo.deletePiiProfile.mockResolvedValue(1);
      repo.wipeOrderPiiByCustomer.mockRejectedValue(new Error('wipe failed'));

      await expect(service.deleteAccount(USER_GUID, TOKEN_HASH)).rejects.toThrow('wipe failed');
      expect(repo.markAnonymized).not.toHaveBeenCalled();
      expect(sessions.delete).not.toHaveBeenCalled();
    });

    it('збій Redis після коміту не ламає видалення (дані вже знеособлено)', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      repo.deletePiiProfile.mockResolvedValue(1);
      repo.wipeOrderPiiByCustomer.mockResolvedValue(0);
      sessions.delete.mockRejectedValue(new Error('redis down'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(service.deleteAccount(USER_GUID, TOKEN_HASH)).resolves.toBeUndefined();
      expect(repo.markAnonymized).toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it('збій очищення геопозиції не ламає видалення: сесія все одно видаляється', async () => {
      repo.findUserById.mockResolvedValue(userRow());
      presence.setOffline.mockRejectedValueOnce(new Error('redis down'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      await expect(service.deleteAccount(USER_GUID, TOKEN_HASH)).resolves.toBeUndefined();
      expect(sessions.delete).toHaveBeenCalledWith(TOKEN_HASH);
      expect(errSpy).toHaveBeenCalled();
      errSpy.mockRestore();
    });

    it('повторне видалення (вже анонімізований) → UNAUTHORIZED без побічних ефектів', async () => {
      repo.findUserById.mockResolvedValue(userRow({ is_anonymized: true }));

      await expect(service.deleteAccount(USER_GUID, TOKEN_HASH)).rejects.toBeInstanceOf(AppError);
      expect(repo.deletePiiProfile).not.toHaveBeenCalled();
      expect(repo.wipeOrderPiiByCustomer).not.toHaveBeenCalled();
      expect(sessions.delete).not.toHaveBeenCalled();
    });
  });
});

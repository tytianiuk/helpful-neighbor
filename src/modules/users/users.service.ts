import { withTransaction } from '../../shared/database/pool.js';
import { decryptFromBuffer, encryptToBuffer, hashPhone } from '../../shared/crypto/pii.js';
import { AppError } from '../../shared/errors/app-error.js';
import { SessionRepository, sessionRepository } from '../auth/session.repository.js';
import { DisputesRepository, disputesRepository } from '../disputes/disputes.repository.js';
import { PresenceRepository, presenceRepository } from '../orders/presence.repository.js';
import { connectionHub } from '../realtime/connection-hub.js';
import { RateLimitRepository, rateLimitRepository } from './rate-limit.repository.js';
import {
  UsersRepository,
  usersRepository,
  type PiiProfileRow,
  type UpdatePiiProfileInput,
  type UserRow,
} from './users.repository.js';

export interface UserProfileDto {
  user_guid: string;
  full_name: string;
  phone: string | null;
  phone_verified: boolean;
  home_address: string | null;
  can_execute: boolean;
  is_moderator: boolean;
}

export interface UpdateProfileInput {
  full_name?: string;
  phone?: string;
  home_address?: string;
}

const PG_UNIQUE_VIOLATION = '23505';

function phoneAlreadyUsed(): AppError {
  return new AppError('PHONE_ALREADY_USED', 'Цей номер телефону вже підтверджено іншим акаунтом');
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === PG_UNIQUE_VIOLATION;
}

function toProfileDto(user: UserRow, profile: PiiProfileRow): UserProfileDto {
  return {
    user_guid: user.user_guid,
    full_name: decryptFromBuffer(profile.full_name_enc),
    phone: profile.phone_enc ? decryptFromBuffer(profile.phone_enc) : null,
    phone_verified: profile.phone_verified,
    home_address: profile.home_address_enc ? decryptFromBuffer(profile.home_address_enc) : null,
    can_execute: user.can_execute,
    is_moderator: user.is_moderator,
  };
}

export class UsersService {
  constructor(
    private readonly users: UsersRepository = usersRepository,
    private readonly sessions: SessionRepository = sessionRepository,
    private readonly disputes: DisputesRepository = disputesRepository,
    private readonly presence: PresenceRepository = presenceRepository,
    private readonly limits: RateLimitRepository = rateLimitRepository,
  ) {}

  /** Профіль поточного користувача з розшифрованими власними PII. */
  async getProfile(userGuid: string): Promise<UserProfileDto> {
    const user = await this.users.findUserById(userGuid);
    if (!user || user.is_anonymized) {
      // Сесія могла пережити видалення акаунта (інший пристрій) — вважаємо її недійсною.
      throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
    }
    const profile = await this.users.findPiiProfile(userGuid);
    if (!profile) {
      throw new AppError('NOT_FOUND', 'Профіль не знайдено');
    }
    return toProfileDto(user, profile);
  }

  /**
   * Оновлює зашифровані персональні дані. Зміна номера телефону:
   *  - відхиляється з PHONE_ALREADY_USED, якщо номер уже підтверджено іншим акаунтом;
   *  - зберігає phone_hash для перевірки унікальності;
   *  - скидає phone_verified та can_execute (вихід на лінію вимагає підтвердженого номера).
   * Кожен виклик враховується в ліміті (429 RATE_LIMITED) ще до звернення до БД.
   */
  async updateProfile(userGuid: string, tokenHash: string, input: UpdateProfileInput): Promise<UserProfileDto> {
    await this.limits.consumeProfileUpdate(userGuid);

    const result = await withTransaction(async (client) => {
      const user = await this.users.findUserById(userGuid, client, true);
      if (!user || user.is_anonymized) {
        throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
      }
      const current = await this.users.findPiiProfile(userGuid, client, true);
      if (!current) {
        throw new AppError('NOT_FOUND', 'Профіль не знайдено');
      }

      const patch: UpdatePiiProfileInput = {};
      let canExecute = user.can_execute;

      if (input.full_name !== undefined) {
        patch.fullNameEnc = encryptToBuffer(input.full_name);
      }
      if (input.home_address !== undefined) {
        patch.homeAddressEnc = encryptToBuffer(input.home_address);
      }
      if (input.phone !== undefined) {
        const currentPhone = current.phone_enc ? decryptFromBuffer(current.phone_enc) : null;
        if (currentPhone !== input.phone) {
          const phoneHash = hashPhone(input.phone);
          if (await this.users.isPhoneVerifiedByAnotherUser(phoneHash, userGuid, client)) {
            throw phoneAlreadyUsed();
          }
          patch.phoneEnc = encryptToBuffer(input.phone);
          patch.phoneHash = phoneHash;
          patch.phoneVerified = false;
          if (canExecute) {
            canExecute = false;
            await this.users.setCanExecute(userGuid, false, client);
          }
        }
      }

      const updated = await this.users.updatePiiProfile(userGuid, patch, client);
      if (!updated) {
        throw new AppError('NOT_FOUND', 'Профіль не знайдено');
      }

      return { dto: toProfileDto({ ...user, can_execute: canExecute }, updated), canExecute };
    });

    // Синхронізуємо прапорець ролі в поточній сесії (після коміту транзакції).
    await this.sessions.updateCanExecute(tokenHash, result.canExecute);
    return result.dto;
  }

  /**
   * Підтвердження телефону (Telegram-бот, ADR_009): номер у форматі E.164 замінює збережений,
   * phone_verified = TRUE, can_execute = TRUE. Унікальність гарантує часткове UNIQUE-правило в БД:
   * при конфлікті (23505) транзакція відкочується з PHONE_ALREADY_USED.
   */
  async markPhoneVerified(userGuid: string, phone: string): Promise<void> {
    try {
      await withTransaction(async (client) => {
        const user = await this.users.findUserById(userGuid, client, true);
        if (!user || user.is_anonymized) {
          throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
        }
        if (!(await this.users.findPiiProfile(userGuid, client, true))) {
          throw new AppError('NOT_FOUND', 'Профіль не знайдено');
        }
        await this.users.updatePiiProfile(
          userGuid,
          { phoneEnc: encryptToBuffer(phone), phoneHash: hashPhone(phone), phoneVerified: true },
          client,
        );
        await this.users.setCanExecute(userGuid, true, client);
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw phoneAlreadyUsed();
      }
      throw err;
    }
  }

  /**
   * Повне GDPR-видалення в одній ACID-транзакції:
   * pii_profiles → DELETE (разом із phone_hash, номер звільняється);
   * order_pii → exact_address_enc = NULL, wiped_at = NOW();
   * disputes.reason → '[REDACTED]' (спори, де користувач замовник або виконавець);
   * users.is_anonymized = TRUE. Після коміту з Redis видаляються геопозиція
   * (geo:executors, executor:online) та поточна сесія.
   * Поки користувач є учасником відкритого спору, видалення відхиляється з ACTIVE_DISPUTE_EXISTS
   * (GDPR ст. 17(3)(e)).
   */
  async deleteAccount(userGuid: string, tokenHash: string): Promise<void> {
    await withTransaction(async (client) => {
      // Порядок блокувань orders → users такий самий, як у переходах FSM, інакше можливий deadlock.
      const disputed = await this.disputes.lockAndCheckOpenByParticipant(userGuid, client);
      const user = await this.users.findUserById(userGuid, client, true);
      if (!user || user.is_anonymized) {
        throw new AppError('UNAUTHORIZED', 'Сесія недійсна');
      }
      if (disputed) {
        throw new AppError('ACTIVE_DISPUTE_EXISTS', 'Акаунт можна видалити лише після вирішення відкритого спору');
      }
      await this.users.deletePiiProfile(userGuid, client);
      await this.users.wipeOrderPiiByCustomer(userGuid, client);
      await this.disputes.redactReasonsByUser(userGuid, client);
      await this.users.markAnonymized(userGuid, client);
    });
    connectionHub.disconnectUser(userGuid);

    try {
      await this.presence.setOffline(userGuid);
    } catch (err) {
      console.error(`Не вдалося видалити геопозицію після GDPR-видалення (${userGuid}):`, err);
    }

    try {
      await this.sessions.delete(tokenHash);
    } catch (err) {
      // Дані вже знеособлено; решта сесій і так відсікається перевіркою is_anonymized.
      console.error('Не вдалося видалити сесію після GDPR-видалення:', err);
    }
  }
}

export const usersService = new UsersService();
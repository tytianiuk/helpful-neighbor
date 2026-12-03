import type { Pool, QueryResultRow } from 'pg';
import { pool, type Queryable } from '../../shared/database/pool.js';

export interface UserRow {
  user_guid: string;
  can_execute: boolean;
  is_moderator: boolean;
  is_anonymized: boolean;
  created_at: Date;
}

export interface PiiProfileRow {
  user_guid: string;
  google_sub_hash: string;
  full_name_enc: Buffer;
  phone_enc: Buffer | null;
  phone_hash: string | null;
  home_address_enc: Buffer | null;
  phone_verified: boolean;
  updated_at: Date;
}

export interface UpdatePiiProfileInput {
  fullNameEnc?: Buffer;
  phoneEnc?: Buffer;
  phoneHash?: string;
  homeAddressEnc?: Buffer;
  phoneVerified?: boolean;
}

const USER_COLUMNS = 'user_guid, can_execute, is_moderator, is_anonymized, created_at';
const PII_COLUMNS =
  'user_guid, google_sub_hash, full_name_enc, phone_enc, phone_hash, home_address_enc, phone_verified, updated_at';

/**
 * Queryable = Pick<Pool | PoolClient, 'query'>; для узгодженої типізації
 * generic-перевантажень приводимо до Pool (під час виконання це або Pool, або PoolClient).
 */
async function run<R extends QueryResultRow>(db: Queryable, text: string, params: unknown[] = []) {
  return (db as Pool).query<R>(text, params);
}

export class UsersRepository {
  /** Пошук активного (неанонімізованого) користувача за SHA-256 хешем Google sub. */
  async findUserByGoogleSubHash(googleSubHash: string, db: Queryable = pool): Promise<UserRow | null> {
    const result = await run<UserRow>(
      db,
      `SELECT u.user_guid, u.can_execute, u.is_moderator, u.is_anonymized, u.created_at
         FROM pii_profiles p
         JOIN users u ON u.user_guid = p.user_guid
        WHERE p.google_sub_hash = $1
          AND u.is_anonymized = FALSE`,
      [googleSubHash],
    );
    return result.rows[0] ?? null;
  }

  async findUserById(userGuid: string, db: Queryable = pool, forUpdate = false): Promise<UserRow | null> {
    const result = await run<UserRow>(
      db,
      `SELECT ${USER_COLUMNS} FROM users WHERE user_guid = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [userGuid],
    );
    return result.rows[0] ?? null;
  }

  async insertUser(db: Queryable = pool): Promise<UserRow> {
    const result = await run<UserRow>(db, `INSERT INTO users DEFAULT VALUES RETURNING ${USER_COLUMNS}`);
    return result.rows[0]!;
  }

  async insertPiiProfile(
    input: { userGuid: string; googleSubHash: string; fullNameEnc: Buffer },
    db: Queryable = pool,
  ): Promise<void> {
    await run(
      db,
      `INSERT INTO pii_profiles (user_guid, google_sub_hash, full_name_enc)
       VALUES ($1, $2, $3)`,
      [input.userGuid, input.googleSubHash, input.fullNameEnc],
    );
  }

  async findPiiProfile(userGuid: string, db: Queryable = pool, forUpdate = false): Promise<PiiProfileRow | null> {
    const result = await run<PiiProfileRow>(
      db,
      `SELECT ${PII_COLUMNS} FROM pii_profiles WHERE user_guid = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [userGuid],
    );
    return result.rows[0] ?? null;
  }

  /** Часткове оновлення: передані `undefined`-поля залишаються без змін (COALESCE). */
  async updatePiiProfile(
    userGuid: string,
    input: UpdatePiiProfileInput,
    db: Queryable = pool,
  ): Promise<PiiProfileRow | null> {
    const result = await run<PiiProfileRow>(
      db,
      `UPDATE pii_profiles
          SET full_name_enc    = COALESCE($2, full_name_enc),
              phone_enc        = COALESCE($3, phone_enc),
              phone_hash       = COALESCE($4, phone_hash),
              home_address_enc = COALESCE($5, home_address_enc),
              phone_verified   = COALESCE($6, phone_verified),
              updated_at       = NOW()
        WHERE user_guid = $1
    RETURNING ${PII_COLUMNS}`,
      [
        userGuid,
        input.fullNameEnc ?? null,
        input.phoneEnc ?? null,
        input.phoneHash ?? null,
        input.homeAddressEnc ?? null,
        input.phoneVerified ?? null,
      ],
    );
    return result.rows[0] ?? null;
  }

  /** Чи підтверджено цей номер (за HMAC-хешем) іншим акаунтом. */
  async isPhoneVerifiedByAnotherUser(
    phoneHash: string,
    excludeUserGuid: string,
    db: Queryable = pool,
  ): Promise<boolean> {
    const result = await run<{ taken: boolean }>(
      db,
      `SELECT EXISTS (
         SELECT 1
           FROM pii_profiles
          WHERE phone_hash = $1
            AND phone_verified = TRUE
            AND user_guid <> $2
       ) AS taken`,
      [phoneHash, excludeUserGuid],
    );
    return result.rows[0]?.taken ?? false;
  }

  async setCanExecute(userGuid: string, canExecute: boolean, db: Queryable = pool): Promise<void> {
    await run(db, `UPDATE users SET can_execute = $2 WHERE user_guid = $1`, [userGuid, canExecute]);
  }

  /** GDPR: фізичне видалення персональних даних профілю (разом із phone_hash). */
  async deletePiiProfile(userGuid: string, db: Queryable = pool): Promise<number> {
    const result = await run(db, `DELETE FROM pii_profiles WHERE user_guid = $1`, [userGuid]);
    return result.rowCount ?? 0;
  }

  /**
   * GDPR: затирання точних адрес у всіх замовленнях користувача-замовника.
   * Адреса в order_pii належить замовнику, тому вибірка йде за customer_guid.
   */
  async wipeOrderPiiByCustomer(customerGuid: string, db: Queryable = pool): Promise<number> {
    const result = await run(
      db,
      `UPDATE order_pii
          SET exact_address_enc = NULL,
              wiped_at          = NOW()
        WHERE order_id IN (SELECT id FROM orders WHERE customer_guid = $1)
          AND (exact_address_enc IS NOT NULL OR wiped_at IS NULL)`,
      [customerGuid],
    );
    return result.rowCount ?? 0;
  }

  async markAnonymized(userGuid: string, db: Queryable = pool): Promise<void> {
    await run(db, `UPDATE users SET is_anonymized = TRUE WHERE user_guid = $1`, [userGuid]);
  }
}

export const usersRepository = new UsersRepository();
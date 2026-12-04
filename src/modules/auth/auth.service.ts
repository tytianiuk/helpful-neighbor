import { randomBytes } from 'node:crypto';
import { OAuth2Client } from 'google-auth-library';
import { env } from '../../config/env.js';
import { hashGoogleSub, hashSessionToken, encryptToBuffer } from '../../shared/crypto/pii.js';
import { pool, withTransaction } from '../../shared/database/pool.js';
import { AppError } from '../../shared/errors/app-error.js';
import { connectionHub } from '../realtime/connection-hub.js';
import { UsersRepository, usersRepository, type UserRow } from '../users/users.repository.js';
import { SESSION_TTL_SECONDS, SessionRepository, sessionRepository } from './session.repository.js';

export interface LoginResult {
  session_token: string;
  expires_in: number;
  user: {
    user_guid: string;
    can_execute: boolean;
    is_moderator: boolean;
  };
}

interface GoogleIdentity {
  sub: string;
  displayName: string;
}

const PG_UNIQUE_VIOLATION = '23505';
const DEFAULT_DISPLAY_NAME = 'Користувач';
const MAX_NAME_LENGTH = 120;

export class AuthService {
  private readonly googleClient = new OAuth2Client(env.GOOGLE_CLIENT_ID);

  constructor(
    private readonly users: UsersRepository = usersRepository,
    private readonly sessions: SessionRepository = sessionRepository,
  ) {}

  /** Верифікація Google ID Token: підпис, термін дії та audience (GOOGLE_CLIENT_ID). */
  private async verifyGoogleToken(idToken: string): Promise<GoogleIdentity> {
    try {
      const ticket = await this.googleClient.verifyIdToken({
        idToken,
        audience: env.GOOGLE_CLIENT_ID,
      });
      const payload = ticket.getPayload();
      if (!payload?.sub) {
        throw new Error('У токені відсутнє поле sub');
      }
      const name = (payload.name ?? payload.given_name ?? '').trim();
      return {
        sub: payload.sub,
        displayName: (name || DEFAULT_DISPLAY_NAME).slice(0, MAX_NAME_LENGTH),
      };
    } catch {
      throw new AppError('UNAUTHORIZED', 'Недійсний Google ID Token');
    }
  }

  /** Створює users + pii_profiles в одній транзакції (email не зберігаємо — мінімізація PII). */
  private async registerUser(googleSubHash: string, displayName: string): Promise<UserRow> {
    return withTransaction(async (client) => {
      const user = await this.users.insertUser(client);
      await this.users.insertPiiProfile(
        {
          userGuid: user.user_guid,
          googleSubHash,
          fullNameEnc: encryptToBuffer(displayName),
        },
        client,
      );
      return user;
    });
  }

  private async findOrRegister(identity: GoogleIdentity): Promise<UserRow> {
    const googleSubHash = hashGoogleSub(identity.sub);

    const existing = await this.users.findUserByGoogleSubHash(googleSubHash, pool);
    if (existing) {
      return existing;
    }

    try {
      return await this.registerUser(googleSubHash, identity.displayName);
    } catch (err) {
      // Гонитва: паралельний вхід того самого акаунта встиг зареєструвати його першим.
      if ((err as { code?: string }).code === PG_UNIQUE_VIOLATION) {
        const concurrent = await this.users.findUserByGoogleSubHash(googleSubHash, pool);
        if (concurrent) {
          return concurrent;
        }
      }
      throw err;
    }
  }

  async loginWithGoogle(idToken: string): Promise<LoginResult> {
    const identity = await this.verifyGoogleToken(idToken);
    const user = await this.findOrRegister(identity);

    const sessionToken = `sec_${randomBytes(32).toString('hex')}`;
    const tokenHash = hashSessionToken(sessionToken);

    await this.sessions.create(tokenHash, {
      userGuid: user.user_guid,
      canExecute: user.can_execute,
      isModerator: user.is_moderator,
    });

    return {
      session_token: sessionToken,
      expires_in: SESSION_TTL_SECONDS,
      user: {
        user_guid: user.user_guid,
        can_execute: user.can_execute,
        is_moderator: user.is_moderator,
      },
    };
  }

  /** Вихід: видаляє ключ session:{token_hash} із Redis. */
  async logout(userGuid: string, tokenHash: string): Promise<void> {
    await this.sessions.delete(tokenHash);
    connectionHub.disconnectSession(userGuid, tokenHash);
  }
}

export const authService = new AuthService();
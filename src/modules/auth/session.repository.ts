import { redis } from '../../shared/redis/client.js';

export const SESSION_TTL_SECONDS = 604_800; // 7 днів

export interface SessionData {
  userGuid: string;
  canExecute: boolean;
  isModerator: boolean;
}

export function sessionKey(tokenHash: string): string {
  return `session:${tokenHash}`;
}

// Оновлюємо поле лише якщо ключ іще існує, щоб не створити сесію без TTL.
const UPDATE_CAN_EXECUTE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  redis.call('HSET', KEYS[1], 'can_execute', ARGV[1])
  return 1
end
return 0
`;

export class SessionRepository {
  async create(tokenHash: string, data: SessionData): Promise<void> {
    const key = sessionKey(tokenHash);
    await redis
      .multi()
      .hset(key, {
        user_guid: data.userGuid,
        can_execute: data.canExecute ? '1' : '0',
        is_moderator: data.isModerator ? '1' : '0',
      })
      .expire(key, SESSION_TTL_SECONDS)
      .exec();
  }

  async find(tokenHash: string): Promise<SessionData | null> {
    const raw = await redis.hgetall(sessionKey(tokenHash));
    if (!raw.user_guid) {
      return null;
    }
    return {
      userGuid: raw.user_guid,
      canExecute: raw.can_execute === '1',
      isModerator: raw.is_moderator === '1',
    };
  }

  async updateCanExecute(tokenHash: string, canExecute: boolean): Promise<void> {
    await redis.eval(UPDATE_CAN_EXECUTE_LUA, 1, sessionKey(tokenHash), canExecute ? '1' : '0');
  }

  async delete(tokenHash: string): Promise<void> {
    await redis.del(sessionKey(tokenHash));
  }
}

export const sessionRepository = new SessionRepository();
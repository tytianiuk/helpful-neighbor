import { redis } from '../../shared/redis/client.js';

export const VERIFICATION_TTL_SECONDS = 300;
export const LINK_RATE_LIMIT = 5;
export const LINK_RATE_WINDOW_SECONDS = 600;

export const verifyTokenKey = (token: string) => `tg_verify:${token}`;
export const verifyChatKey = (chatId: number) => `tg_chat:${chatId}`;
export const linkRateKey = (userGuid: string) => `ratelimit:tg_link:${userGuid}`;

// INCR і EXPIRE атомарно, щоб лічильник не лишився без TTL.
const HIT_LUA = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return {count, redis.call('TTL', KEYS[1])}
`;

/** Тимчасові ключі підтвердження телефону (data-model.md §5). */
export class PhoneVerificationRepository {
  async saveToken(token: string, userGuid: string): Promise<void> {
    await redis.set(verifyTokenKey(token), userGuid, 'EX', VERIFICATION_TTL_SECONDS);
  }

  /** Читає й одразу видаляє: токен одноразовий. */
  async consumeToken(token: string): Promise<string | null> {
    return redis.getdel(verifyTokenKey(token));
  }

  async saveChat(chatId: number, userGuid: string): Promise<void> {
    await redis.set(verifyChatKey(chatId), userGuid, 'EX', VERIFICATION_TTL_SECONDS);
  }

  async findChat(chatId: number): Promise<string | null> {
    return redis.get(verifyChatKey(chatId));
  }

  async deleteChat(chatId: number): Promise<void> {
    await redis.del(verifyChatKey(chatId));
  }

  /** Фіксоване вікно: номер запиту в ньому та секунди до його кінця. */
  async hitLinkRate(userGuid: string): Promise<{ count: number; retryAfter: number }> {
    const [count, retryAfter] = (await redis.eval(HIT_LUA, 1, linkRateKey(userGuid), LINK_RATE_WINDOW_SECONDS)) as [
      number,
      number,
    ];
    return { count, retryAfter };
  }
}

export const phoneVerificationRepository = new PhoneVerificationRepository();

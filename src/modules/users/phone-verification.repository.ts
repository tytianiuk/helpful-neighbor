import { redis } from '../../shared/redis/client.js';
import { hitFixedWindow } from '../../shared/redis/rate-limit.js';

export const VERIFICATION_TTL_SECONDS = 300;
export const LINK_RATE_LIMIT = 5;
export const LINK_RATE_WINDOW_SECONDS = 600;

export const verifyTokenKey = (token: string) => `tg_verify:${token}`;
export const verifyChatKey = (chatId: number) => `tg_chat:${chatId}`;
export const linkRateKey = (userGuid: string) => `ratelimit:tg_link:${userGuid}`;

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
    return hitFixedWindow(linkRateKey(userGuid), LINK_RATE_WINDOW_SECONDS);
  }
}

export const phoneVerificationRepository = new PhoneVerificationRepository();

import { AppError } from '../../shared/errors/app-error.js';
import { hitFixedWindow } from '../../shared/redis/rate-limit.js';

export const RATE_WINDOW_SECONDS = 600;
export const PROFILE_UPDATE_RATE_LIMIT = 10;
export const DATA_EXPORT_RATE_LIMIT = 5;

export const profileUpdateRateKey = (userGuid: string) => `ratelimit:profile_update:${userGuid}`;
export const dataExportRateKey = (userGuid: string) => `ratelimit:data_export:${userGuid}`;

async function consume(key: string, limit: number): Promise<void> {
  const { count, retryAfter } = await hitFixedWindow(key, RATE_WINDOW_SECONDS);
  if (count > limit) {
    throw new AppError('RATE_LIMITED', 'Забагато запитів, спробуйте пізніше', { retry_after: retryAfter });
  }
}

/** Ліміти запитів на користувача (data-model.md §5). Перевищення — 429 RATE_LIMITED. */
export class RateLimitRepository {
  /** Захист від перебору номерів через 409 PHONE_ALREADY_USED (ADR_009). */
  consumeProfileUpdate(userGuid: string): Promise<void> {
    return consume(profileUpdateRateKey(userGuid), PROFILE_UPDATE_RATE_LIMIT);
  }

  consumeDataExport(userGuid: string): Promise<void> {
    return consume(dataExportRateKey(userGuid), DATA_EXPORT_RATE_LIMIT);
  }
}

export const rateLimitRepository = new RateLimitRepository();

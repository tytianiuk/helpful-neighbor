import { AppError } from '../../shared/errors/app-error.js';
import { hitFixedWindow } from '../../shared/redis/rate-limit.js';

export const GEO_REVERSE_RATE_LIMIT = 30;
export const GEO_REVERSE_WINDOW_SECONDS = 600;
/** Правила публічного Nominatim: не більше 1 запиту за секунду на застосунок. */
export const GEO_UPSTREAM_RATE_LIMIT = 1;
export const GEO_UPSTREAM_WINDOW_SECONDS = 1;

export const geoReverseRateKey = (userGuid: string) => `ratelimit:geo_reverse:${userGuid}`;
export const GEO_UPSTREAM_RATE_KEY = 'ratelimit:geo_upstream';

/** Ліміти зворотного геокодування (data-model.md §5, ADR_014). */
export class GeoRateLimitRepository {
  async consumeUser(userGuid: string): Promise<void> {
    const { count, retryAfter } = await hitFixedWindow(geoReverseRateKey(userGuid), GEO_REVERSE_WINDOW_SECONDS);
    if (count > GEO_REVERSE_RATE_LIMIT) {
      throw new AppError('RATE_LIMITED', 'Забагато запитів, спробуйте пізніше', { retry_after: retryAfter });
    }
  }

  /** `false` — у цьому вікні запит до провайдера вже був. */
  async tryAcquireUpstream(): Promise<boolean> {
    const { count } = await hitFixedWindow(GEO_UPSTREAM_RATE_KEY, GEO_UPSTREAM_WINDOW_SECONDS);
    return count <= GEO_UPSTREAM_RATE_LIMIT;
  }
}

export const geoRateLimitRepository = new GeoRateLimitRepository();

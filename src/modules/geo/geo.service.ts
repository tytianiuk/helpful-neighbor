import { GeoRateLimitRepository, geoRateLimitRepository } from './geo-rate-limit.repository.js';
import type { ReverseQuery } from './geo.schemas.js';
import { NominatimClient, nominatimClient } from './nominatim.client.js';

export class GeoService {
  constructor(
    private readonly geocoder: NominatimClient = nominatimClient,
    private readonly limits: GeoRateLimitRepository = geoRateLimitRepository,
  ) {}

  /**
   * Адреса — лише підказка (nfr.md §2): будь-яка невдача провайдера дає `null`.
   * `onFailure` отримує тільки назву помилки: повідомлення могло б містити координати.
   */
  async reverse(
    userGuid: string,
    { lat, lng }: ReverseQuery,
    onFailure: (reason: string) => void = () => undefined,
  ): Promise<{ address: string | null }> {
    await this.limits.consumeUser(userGuid);
    if (!this.geocoder.enabled || !(await this.limits.tryAcquireUpstream())) return { address: null };
    try {
      return { address: await this.geocoder.reverse(lat, lng) };
    } catch (err) {
      onFailure(err instanceof Error ? err.name : 'UnknownError');
      return { address: null };
    }
  }
}

export const geoService = new GeoService();

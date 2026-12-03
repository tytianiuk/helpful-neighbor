import { redis } from '../../shared/redis/client.js';

export const GEO_EXECUTORS_KEY = 'geo:executors';
export const ONLINE_TTL_SECONDS = 30;

export function onlineKey(userGuid: string): string {
  return `executor:online:${userGuid}`;
}

export class PresenceRepository {
  /** GEOADD (порядок lng, lat) та оновлення TTL прапорця активності. */
  async setOnline(userGuid: string, lat: number, lng: number): Promise<void> {
    const results = await redis
      .multi()
      .geoadd(GEO_EXECUTORS_KEY, lng, lat, userGuid)
      .set(onlineKey(userGuid), '1', 'EX', ONLINE_TTL_SECONDS)
      .exec();
    const failed = results?.find(([err]) => err);
    if (failed) throw failed[0]!;
  }

  async setOffline(userGuid: string): Promise<void> {
    await redis.multi().zrem(GEO_EXECUTORS_KEY, userGuid).del(onlineKey(userGuid)).exec();
  }
}

export const presenceRepository = new PresenceRepository();

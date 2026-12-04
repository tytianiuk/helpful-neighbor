import { redis } from '../../shared/redis/client.js';

export const GEO_EXECUTORS_KEY = 'geo:executors';
export const ONLINE_TTL_SECONDS = 30;

export function onlineKey(userGuid: string): string {
  return `executor:online:${userGuid}`;
}

const STALE_BATCH_SIZE = 100;

export interface NearbyExecutor {
  userGuid: string;
  distanceMeters: number;
}

// Пінг не повинен повертати на лінію того, хто вийшов або чий TTL уже сплив.
const REFRESH_IF_ONLINE_LUA = `
if redis.call('EXISTS', KEYS[2]) == 0 then
  return 0
end
redis.call('GEOADD', KEYS[1], ARGV[1], ARGV[2], ARGV[3])
redis.call('EXPIRE', KEYS[2], ARGV[4])
return 1
`;

// Перевірка й видалення атомарні, щоб не прибрати щойно повернутого виконавця.
const REMOVE_IF_STALE_LUA = `
if redis.call('EXISTS', KEYS[2]) == 0 then
  return redis.call('ZREM', KEYS[1], ARGV[1])
end
return 0
`;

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

  /** Оновлює позицію й TTL лише для того, хто вже онлайн. */
  async refreshIfOnline(userGuid: string, lat: number, lng: number): Promise<boolean> {
    const result = await redis.eval(
      REFRESH_IF_ONLINE_LUA,
      2,
      GEO_EXECUTORS_KEY,
      onlineKey(userGuid),
      lng,
      lat,
      userGuid,
      ONLINE_TTL_SECONDS,
    );
    return result === 1;
  }

  /** GEOSEARCH по geo:executors; учасники без executor:online відкидаються. */
  async findOnlineNearby(lat: number, lng: number, radiusMeters: number): Promise<NearbyExecutor[]> {
    const found = (await redis.call(
      'GEOSEARCH',
      GEO_EXECUTORS_KEY,
      'FROMLONLAT',
      lng,
      lat,
      'BYRADIUS',
      radiusMeters,
      'm',
      'ASC',
      'WITHDIST',
    )) as [string, string][];
    if (found.length === 0) return [];

    const pipeline = redis.pipeline();
    for (const [userGuid] of found) pipeline.exists(onlineKey(userGuid));
    const online = (await pipeline.exec()) ?? [];

    return found
      .filter((_, index) => online[index]?.[1] === 1)
      .map(([userGuid, distance]) => ({ userGuid, distanceMeters: Math.round(Number(distance)) }));
  }

  /** Прибирає з geo:executors тих, чий executor:online уже сплив. Повертає їх кількість. */
  async removeStale(shouldStop: () => boolean = () => false): Promise<number> {
    let cursor = '0';
    let removed = 0;
    do {
      const [next, entries] = await redis.zscan(GEO_EXECUTORS_KEY, cursor, 'COUNT', STALE_BATCH_SIZE);
      cursor = next;
      // ZSCAN повертає пари [member, score, ...]
      const members = entries.filter((_, index) => index % 2 === 0);
      if (members.length === 0) continue;

      const pipeline = redis.pipeline();
      for (const userGuid of members) {
        pipeline.eval(REMOVE_IF_STALE_LUA, 2, GEO_EXECUTORS_KEY, onlineKey(userGuid), userGuid);
      }
      for (const [err, count] of (await pipeline.exec()) ?? []) {
        if (err) throw err;
        removed += Number(count);
      }
    } while (cursor !== '0' && !shouldStop());
    return removed;
  }
}

export const presenceRepository = new PresenceRepository();

import { Redis } from 'ioredis';
import { env } from '../../config/env.js';

/**
 * Фабрика окремих з'єднань. Потрібна, зокрема, для PaymentRetryWorker,
 * якому для блокуючого BRPOP потрібне власне з'єднання.
 */
export function createRedisConnection(name = 'nh-main'): Redis {
  const client = new Redis(env.REDIS_URL, {
    connectionName: name,
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    retryStrategy: (times) => Math.min(times * 200, 3_000),
  });

  client.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.error(`[redis:${name}] помилка з'єднання:`, err.message);
  });

  return client;
}

export const redis = createRedisConnection();

export async function checkRedis(): Promise<void> {
  const reply = await redis.ping();
  if (reply !== 'PONG') {
    throw new Error(`Неочікувана відповідь Redis: ${reply}`);
  }
}

export async function closeRedis(): Promise<void> {
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

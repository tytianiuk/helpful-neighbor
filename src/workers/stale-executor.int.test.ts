/** StaleExecutorWorker на реальному Redis: runOnce() без таймерів (`docker compose up -d`). */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { GEO_EXECUTORS_KEY, onlineKey, presenceRepository } from '../modules/orders/presence.repository.js';
import { closeRedis, redis } from '../shared/redis/client.js';
import { createStaleExecutorWorker } from './stale-executor.worker.js';

const created: string[] = [];

async function executor(online: boolean): Promise<string> {
  const guid = randomUUID();
  created.push(guid);
  await presenceRepository.setOnline(guid, 50.451, 30.521);
  if (!online) await redis.del(onlineKey(guid)); // TTL сплив
  return guid;
}

describe('StaleExecutorWorker', () => {
  beforeEach(async () => {
    await redis.del(GEO_EXECUTORS_KEY); // тестова Redis DB 15
  });

  afterAll(async () => {
    await redis.del(GEO_EXECUTORS_KEY, ...created.map(onlineKey));
    await closeRedis();
  });

  it('прибирає лише тих, чий executor:online сплив', async () => {
    const online = await executor(true);
    const stale = await executor(false);
    const worker = createStaleExecutorWorker();

    expect(await worker.runOnce()).toBe(1);
    expect(await worker.runOnce()).toBe(0);
    expect(await redis.zscore(GEO_EXECUTORS_KEY, online)).not.toBeNull();
    expect(await redis.zscore(GEO_EXECUTORS_KEY, stale)).toBeNull();
  });

  it('обходить увесь індекс пакетами', async () => {
    for (let i = 0; i < 250; i += 1) await executor(false);
    const online = await executor(true);

    expect(await createStaleExecutorWorker().runOnce()).toBe(250);
    expect(await redis.zrange(GEO_EXECUTORS_KEY, 0, -1)).toEqual([online]);
  });
});

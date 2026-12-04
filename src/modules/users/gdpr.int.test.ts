/** DELETE /api/v1/me на реальних PostgreSQL і Redis (`docker compose up -d`). */
import { describe, expect, it } from 'vitest';
import { redis } from '../../shared/redis/client.js';
import { app, createExecutor, HERE, setupIntegration, type TestUser } from '../../test/int-helpers.js';
import { GEO_EXECUTORS_KEY, onlineKey } from '../orders/presence.repository.js';

setupIntegration();

async function goOnline(user: TestUser) {
  const res = await app.inject({
    method: 'PUT',
    url: '/api/v1/executor/status',
    headers: user.headers,
    payload: { status: 'ONLINE', ...HERE },
  });
  expect(res.statusCode).toBe(200);
}

describe('DELETE /me прибирає геопозицію', () => {
  it('користувач зникає з geo:executors і executor:online, інші лишаються', async () => {
    const leaving = await createExecutor();
    const staying = await createExecutor();
    await goOnline(leaving);
    await goOnline(staying);
    expect(await redis.zscore(GEO_EXECUTORS_KEY, leaving.guid)).not.toBeNull();
    expect(await redis.exists(onlineKey(leaving.guid))).toBe(1);

    const res = await app.inject({ method: 'DELETE', url: '/api/v1/me', headers: leaving.headers });

    expect(res.statusCode).toBe(204);
    expect(await redis.zscore(GEO_EXECUTORS_KEY, leaving.guid)).toBeNull();
    expect(await redis.geopos(GEO_EXECUTORS_KEY, leaving.guid)).toEqual([null]);
    expect(await redis.exists(onlineKey(leaving.guid))).toBe(0);
    expect(await redis.zscore(GEO_EXECUTORS_KEY, staying.guid)).not.toBeNull();
  });
});

/** Rate limit PATCH /api/v1/me/profile (ADR_009) на реальних PostgreSQL і Redis. */
import { describe, expect, it } from 'vitest';
import { hashPhone } from '../../shared/crypto/pii.js';
import { pool } from '../../shared/database/pool.js';
import { redis } from '../../shared/redis/client.js';
import { app, createUser, get, setupIntegration, type TestUser } from '../../test/int-helpers.js';
import { profileUpdateRateKey } from './rate-limit.repository.js';

setupIntegration();

const TAKEN = '+380501234567';
const FREE = '+380509998877';

const patch = (user: TestUser, payload: object) =>
  app.inject({ method: 'PATCH', url: '/api/v1/me/profile', headers: user.headers, payload });

describe('PATCH /api/v1/me/profile: ліміт 10 запитів за 10 хв', () => {
  it('перебір номерів обривається на 11-му запиті з 429; дані не змінюються', async () => {
    const owner = await createUser();
    await pool.query('UPDATE pii_profiles SET phone_hash = $2, phone_verified = TRUE WHERE user_guid = $1', [
      owner.guid,
      hashPhone(TAKEN),
    ]);
    const attacker = await createUser();

    for (let i = 0; i < 9; i += 1) {
      expect((await patch(attacker, { phone: TAKEN })).statusCode).toBe(409);
    }
    // Успішні запити теж рахуються
    expect((await patch(attacker, { full_name: 'Десятий' })).statusCode).toBe(200);

    const blocked = await patch(attacker, { phone: TAKEN });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('RATE_LIMITED');
    const { retry_after: retryAfter } = blocked.json().error.details;
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(600);

    // Вільний номер відповідає так само, тож зайнятість не з'ясувати
    expect((await patch(attacker, { phone: FREE })).statusCode).toBe(429);
    expect((await get(attacker, '/me')).json()).toMatchObject({ full_name: 'Десятий', phone: null });

    const ttl = await redis.ttl(profileUpdateRateKey(attacker.guid));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(600);
    expect((await patch(await createUser(), { full_name: 'Інший' })).statusCode).toBe(200);
  });
});

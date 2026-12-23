import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../shared/database/pool.js', () => ({ pool: { query: vi.fn() } }));

import { UsersRepository } from './users.repository.js';

const GUID = '550e8400-e29b-41d4-a716-446655440000';

function fakeDb(rows: unknown[] = [], rowCount = rows.length) {
  return { query: vi.fn().mockResolvedValue({ rows, rowCount }) };
}

function lastCall(db: ReturnType<typeof fakeDb>) {
  const [sql, params] = db.query.mock.calls.at(-1)! as [string, unknown[]];
  return { sql, params };
}

describe('UsersRepository', () => {
  let repo: UsersRepository;

  beforeEach(() => {
    repo = new UsersRepository();
  });

  it('findUserByGoogleSubHash: шукає за хешем і виключає анонімізованих', async () => {
    const db = fakeDb([{ user_guid: GUID }]);
    const user = await repo.findUserByGoogleSubHash('hash', db as never);
    const { sql, params } = lastCall(db);

    expect(user).toEqual({ user_guid: GUID });
    expect(sql).toMatch(/google_sub_hash\s*=\s*\$1/);
    expect(sql).toMatch(/is_anonymized\s*=\s*FALSE/);
    expect(params).toEqual(['hash']);
  });

  it('findUserByGoogleSubHash: повертає null, якщо рядків немає', async () => {
    expect(await repo.findUserByGoogleSubHash('x', fakeDb() as never)).toBeNull();
  });

  it('findUserById / findPiiProfile: FOR UPDATE лише на вимогу', async () => {
    const db = fakeDb();
    await repo.findUserById(GUID, db as never);
    expect(lastCall(db).sql).not.toMatch(/FOR UPDATE/);
    await repo.findUserById(GUID, db as never, true);
    expect(lastCall(db).sql).toMatch(/FOR UPDATE/);

    await repo.findPiiProfile(GUID, db as never);
    expect(lastCall(db).sql).not.toMatch(/FOR UPDATE/);
    await repo.findPiiProfile(GUID, db as never, true);
    expect(lastCall(db).sql).toMatch(/FOR UPDATE/);
  });

  it('findPiiProfile: вибирає phone_hash', async () => {
    const db = fakeDb();
    await repo.findPiiProfile(GUID, db as never);
    expect(lastCall(db).sql).toMatch(/phone_hash/);
  });

  it('insertPiiProfile: передає лише анонімні ідентифікатори та зашифроване ім\'я', async () => {
    const db = fakeDb();
    const enc = Buffer.from('enc');
    await repo.insertPiiProfile({ userGuid: GUID, googleSubHash: 'h', fullNameEnc: enc }, db as never);
    const { sql, params } = lastCall(db);

    expect(sql).toMatch(/INSERT INTO pii_profiles/);
    expect(params).toEqual([GUID, 'h', enc]);
  });

  it('updatePiiProfile: непередані поля стають NULL (COALESCE залишає старі значення)', async () => {
    const db = fakeDb([{ user_guid: GUID }]);
    await repo.updatePiiProfile(GUID, { phoneVerified: false }, db as never);
    const { sql, params } = lastCall(db);

    expect(sql).toMatch(/COALESCE\(\$2, full_name_enc\)/);
    expect(sql).toMatch(/phone_hash\s*=\s*COALESCE\(\$4, phone_hash\)/);
    expect(params).toEqual([GUID, null, null, null, null, false]);
  });

  it('updatePiiProfile: передає phone_hash четвертим параметром', async () => {
    const db = fakeDb([{ user_guid: GUID }]);
    await repo.updatePiiProfile(GUID, { phoneHash: 'abc' }, db as never);
    expect(lastCall(db).params).toEqual([GUID, null, null, 'abc', null, null]);
  });

  it('isPhoneVerifiedByAnotherUser: шукає за хешем серед підтверджених, виключаючи себе', async () => {
    const db = fakeDb([{ taken: true }]);
    expect(await repo.isPhoneVerifiedByAnotherUser('hash', GUID, db as never)).toBe(true);
    const { sql, params } = lastCall(db);

    expect(sql).toMatch(/phone_hash\s*=\s*\$1/);
    expect(sql).toMatch(/phone_verified\s*=\s*TRUE/);
    expect(sql).toMatch(/user_guid\s*<>\s*\$2/);
    expect(params).toEqual(['hash', GUID]);
  });

  it('isPhoneVerifiedByAnotherUser: false, якщо рядків немає', async () => {
    expect(await repo.isPhoneVerifiedByAnotherUser('h', GUID, fakeDb() as never)).toBe(false);
  });

  it('deletePiiProfile: повертає кількість видалених рядків', async () => {
    const db = fakeDb([], 1);
    expect(await repo.deletePiiProfile(GUID, db as never)).toBe(1);
    expect(lastCall(db).sql).toMatch(/DELETE FROM pii_profiles WHERE user_guid = \$1/);
  });

  it('wipeOrderPiiByCustomer: exact_address_enc = NULL, wiped_at = NOW(), лише замовлення замовника', async () => {
    const db = fakeDb([], 3);
    const count = await repo.wipeOrderPiiByCustomer(GUID, db as never);
    const { sql, params } = lastCall(db);

    expect(count).toBe(3);
    expect(sql).toMatch(/UPDATE order_pii/);
    expect(sql).toMatch(/exact_address_enc\s*=\s*NULL/);
    expect(sql).toMatch(/wiped_at\s*=\s*NOW\(\)/);
    expect(sql).toMatch(/customer_guid\s*=\s*\$1/);
    expect(sql).not.toMatch(/executor_guid/);
    expect(params).toEqual([GUID]);
  });

  it('markAnonymized: is_anonymized = TRUE', async () => {
    const db = fakeDb();
    await repo.markAnonymized(GUID, db as never);
    expect(lastCall(db).sql).toMatch(/is_anonymized\s*=\s*TRUE/);
  });

  it('використовує переданий клієнт (транзакцію), а не глобальний пул', async () => {
    const db = fakeDb();
    await repo.setCanExecute(GUID, true, db as never);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(lastCall(db).params).toEqual([GUID, true]);
  });
});
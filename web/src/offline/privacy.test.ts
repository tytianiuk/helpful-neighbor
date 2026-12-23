import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Order } from '../api/types';
import { sessionStore } from '../auth/session-store';
import { mockFetch, signIn, USER } from '../test/helpers';
import { clearLocalData, db } from './db';
import { MutationQueue } from './queue';
import { loadSnapshot, saveSnapshot, updateSnapshotStatus } from './snapshots';

const ADDRESS = 'вул. Політехнічна, 14, кв. 48';
const PHONE = '+380671234567';
const order: Order = {
  id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  customer_guid: 'c0000000-0000-4000-8000-000000000000',
  executor_guid: USER,
  category: 'DELIVERY',
  description: 'Купити воду',
  reward_amount: 15000,
  status: 'ACCEPTED',
  approx_lat: 50.451,
  approx_lng: 30.521,
  photo_url: 'http://s3.test/photo',
  private_details: { exact_address: ADDRESS, customer_phone: PHONE },
  confirm_deadline_at: null,
};

beforeEach(async () => {
  await clearLocalData();
  signIn();
});
afterEach(() => {
  vi.unstubAllGlobals();
  sessionStore.clear();
});

async function dump(): Promise<string> {
  const instance = await db();
  return JSON.stringify([await instance.getAll('orders'), await instance.getAll('mutations'), localStorage]);
}

describe('PII не зберігаються на пристрої (ADR_007)', () => {
  it('знімок замовлення не містить адреси, телефону, координат і посилання на фото', async () => {
    await saveSnapshot(USER, order);
    const text = await dump();
    expect(text).not.toContain(ADDRESS);
    expect(text).not.toContain(PHONE);
    expect(text).not.toContain('s3.test');
    expect(text).not.toContain('50.451');
    expect(text).not.toContain('approx_');
    expect(await loadSnapshot(USER, order.id)).toMatchObject({ status: 'ACCEPTED', private_details: null });
  });

  it('відповідь accept з private_details не потрапляє в IndexedDB', async () => {
    mockFetch(() => ({ body: order }));
    const result = await new MutationQueue().submit({ orderId: order.id, action: 'accept' });
    expect(result).toMatchObject({ status: 'sent', data: { private_details: { exact_address: ADDRESS } } });
    expect(await dump()).not.toContain(ADDRESS);
    expect(await dump()).not.toContain('50.451');
  });

  it('завершене замовлення прибирається зі знімків', async () => {
    await saveSnapshot(USER, order);
    await updateSnapshotStatus(USER, order.id, 'COMPLETED');
    expect(await loadSnapshot(USER, order.id)).toBeNull();
  });

  it('сесія зберігає лише токен і прапорці ролей', () => {
    sessionStore.updateUser({ user_guid: USER, can_execute: false, is_moderator: true, phone: PHONE } as never);
    const raw = localStorage.getItem('nh.session')!;
    expect(raw).toContain('"is_moderator":true');
    expect(raw).not.toContain(PHONE);
  });
});

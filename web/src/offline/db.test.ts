import { describe, expect, it } from 'vitest';
import { db, DB_NAME, DB_VERSION } from './db';

const USER = 'u0000000-0000-4000-8000-000000000001';
const OTHER = 'u0000000-0000-4000-8000-000000000002';

/** База у вигляді, в якому її створювала версія 1: сховища без індексів. */
function openV1(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('mutations', { keyPath: 'seq', autoIncrement: true });
      request.result.createObjectStore('orders', { keyPath: ['userGuid', 'id'] });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function seed(instance: IDBDatabase): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = instance.transaction(['mutations', 'orders'], 'readwrite');
    for (const userGuid of [USER, OTHER, USER]) {
      tx.objectStore('mutations').add({ userGuid, orderId: 'o1', action: 'start', state: 'pending' });
    }
    tx.objectStore('orders').put({ userGuid: USER, id: 'o1', status: 'ACCEPTED' });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

describe('схема IndexedDB', () => {
  it('оновлення з v1 зберігає дані й додає індекс userGuid', async () => {
    const v1 = await openV1();
    await seed(v1);
    v1.close();

    const instance = await db();
    expect(instance.version).toBe(DB_VERSION);
    expect([...instance.transaction('mutations').store.indexNames]).toContain('userGuid');
    expect([...instance.transaction('orders').store.indexNames]).toContain('userGuid');

    const mine = await instance.getAllFromIndex('mutations', 'userGuid', USER);
    expect(mine.map((item) => item.seq)).toEqual([1, 3]);
    expect(await instance.getAllFromIndex('mutations', 'userGuid', OTHER)).toHaveLength(1);
    expect(await instance.getAllFromIndex('orders', 'userGuid', USER)).toHaveLength(1);
  });
});

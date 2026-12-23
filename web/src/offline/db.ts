import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Order } from '../api/types';

export type MutationAction = 'accept' | 'start' | 'complete' | 'confirm' | 'dispute' | 'cancel';

export interface QueuedMutation {
  /** Порядковий номер = порядок відправки. */
  seq: number;
  userGuid: string;
  orderId: string;
  action: MutationAction;
  idempotencyKey: string;
  /** Причина спору. */
  reason?: string;
  /** Фото зберігається байтами: надійніше за Blob в IndexedDB на iOS. */
  photo?: { buffer: ArrayBuffer; type: string };
  s3Key?: string;
  /** complete вже відправлявся з s3Key — ключ об'єкта більше не змінюється. */
  completeAttempted?: boolean;
  reuploads?: number;
  state: 'pending' | 'sending' | 'failed';
  attempts: number;
  error?: { status: number; code: string; message: string };
  createdAt: number;
}

/** Знімок активного замовлення без адреси, телефону та посилання на фото (ADR_007). */
export interface OrderSnapshot extends Omit<Order, 'private_details' | 'photo_url'> {
  userGuid: string;
}

interface Schema extends DBSchema {
  mutations: { key: number; value: QueuedMutation; indexes: { userGuid: string } };
  orders: { key: [string, string]; value: OrderSnapshot; indexes: { userGuid: string } };
}

export const DB_NAME = 'neighbor-helper';
/** v1: сховища mutations та orders; v2: індекс userGuid в обох. */
export const DB_VERSION = 2;

let database: Promise<IDBPDatabase<Schema>> | undefined;

export function db(): Promise<IDBPDatabase<Schema>> {
  database ??= openDB<Schema>(DB_NAME, DB_VERSION, {
    // Кожен крок ідемпотентний: upgrade однаково доводить до актуальної схеми і нову базу, і стару
    upgrade(instance, _oldVersion, _newVersion, transaction) {
      const mutations = instance.objectStoreNames.contains('mutations')
        ? transaction.objectStore('mutations')
        : instance.createObjectStore('mutations', { keyPath: 'seq', autoIncrement: true });
      if (!mutations.indexNames.contains('userGuid')) mutations.createIndex('userGuid', 'userGuid');

      const orders = instance.objectStoreNames.contains('orders')
        ? transaction.objectStore('orders')
        : instance.createObjectStore('orders', { keyPath: ['userGuid', 'id'] });
      if (!orders.indexNames.contains('userGuid')) orders.createIndex('userGuid', 'userGuid');
    },
  });
  return database;
}

/** Вихід і видалення акаунта: на пристрої не лишається нічого. */
export async function clearLocalData(): Promise<void> {
  const instance = await db();
  await instance.clear('mutations');
  await instance.clear('orders');
}

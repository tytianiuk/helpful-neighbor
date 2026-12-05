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
  mutations: { key: number; value: QueuedMutation };
  orders: { key: [string, string]; value: OrderSnapshot };
}

let database: Promise<IDBPDatabase<Schema>> | undefined;

export function db(): Promise<IDBPDatabase<Schema>> {
  database ??= openDB<Schema>('neighbor-helper', 1, {
    upgrade(instance) {
      instance.createObjectStore('mutations', { keyPath: 'seq', autoIncrement: true });
      instance.createObjectStore('orders', { keyPath: ['userGuid', 'id'] });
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

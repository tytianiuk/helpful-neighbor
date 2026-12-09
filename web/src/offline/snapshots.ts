import type { Order, OrderStatus } from '../api/types';
import { isTerminal } from '../lib/actions';
import { db, type OrderSnapshot } from './db';

/** Зберігає лише перелічені поля; завершене замовлення прибирається. */
export async function saveSnapshot(userGuid: string, order: Order): Promise<void> {
  const instance = await db();
  if (isTerminal(order.status)) {
    await instance.delete('orders', [userGuid, order.id]);
    return;
  }
  await instance.put('orders', {
    userGuid,
    id: order.id,
    customer_guid: order.customer_guid,
    executor_guid: order.executor_guid,
    category: order.category,
    description: order.description,
    reward_amount: order.reward_amount,
    status: order.status,
    confirm_deadline_at: order.confirm_deadline_at,
  });
}

export async function updateSnapshotStatus(userGuid: string, orderId: string, status: OrderStatus): Promise<void> {
  const instance = await db();
  const snapshot = await instance.get('orders', [userGuid, orderId]);
  if (!snapshot) return;
  if (isTerminal(status)) await instance.delete('orders', [userGuid, orderId]);
  else await instance.put('orders', { ...snapshot, status });
}

const toOrder = ({ userGuid: _, ...order }: OrderSnapshot): Order => ({
  ...order,
  private_details: null,
  photo_url: null,
});

export async function loadSnapshot(userGuid: string, orderId: string): Promise<Order | null> {
  const snapshot = await (await db()).get('orders', [userGuid, orderId]);
  return snapshot ? toOrder(snapshot) : null;
}

export async function loadSnapshots(userGuid: string, role: 'customer' | 'executor'): Promise<Order[]> {
  const mine = await (await db()).getAllFromIndex('orders', 'userGuid', userGuid);
  const field = role === 'customer' ? 'customer_guid' : 'executor_guid';
  return mine.filter((item) => item[field] === userGuid).map(toOrder);
}

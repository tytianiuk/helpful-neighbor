import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ordersApi } from '../../api/endpoints';
import { NetworkError } from '../../api/errors';
import type { Order } from '../../api/types';
import { useAuth } from '../../auth/AuthProvider';
import { queryKeys } from '../../lib/query-keys';
import type { MutationAction } from '../../offline/db';
import { mutationQueue, type NewMutation } from '../../offline/queue';
import { loadSnapshot, loadSnapshots, saveSnapshot } from '../../offline/snapshots';
import { ACTION_LABELS, useQueue } from '../../offline/useQueue';

/** Картка замовлення; без мережі — знімок з IndexedDB (без адреси, телефону й фото). */
export function useOrder(id: string) {
  const userGuid = useAuth().user!.user_guid;
  const query = useQuery({
    queryKey: queryKeys.order(id),
    queryFn: async () => {
      const order = await ordersApi.get(id);
      await saveSnapshot(userGuid, order);
      return order;
    },
    // photo_url — тимчасове посилання на 5 хв; оплату опитуємо частіше на випадок пропущеної WS-події
    refetchInterval: (state) => (state.state.data?.status === 'PENDING_PAYMENT' ? 5_000 : 4 * 60_000),
  });
  const [snapshot, setSnapshot] = useState<Order | null>(null);
  const offline = query.error instanceof NetworkError;

  useEffect(() => {
    if (offline && !query.data) void loadSnapshot(userGuid, id).then(setSnapshot);
  }, [offline, query.data, userGuid, id]);

  const order = query.data ?? (offline && snapshot?.id === id ? snapshot : undefined);
  return { order, stale: offline && !!order, isLoading: query.isLoading, error: order ? null : query.error };
}

export function useOrderList(role: 'customer' | 'executor', status: 'active' | 'history') {
  const userGuid = useAuth().user!.user_guid;
  const query = useQuery({
    queryKey: queryKeys.orderList(role, status),
    queryFn: async () => {
      const { items } = await ordersApi.list(role, status);
      if (status === 'active') await Promise.all(items.map((order) => saveSnapshot(userGuid, order)));
      return items;
    },
  });
  const [snapshots, setSnapshots] = useState<Order[]>([]);
  const offline = query.error instanceof NetworkError;

  useEffect(() => {
    if (offline && status === 'active') void loadSnapshots(userGuid, role).then(setSnapshots);
    else setSnapshots([]);
  }, [offline, status, userGuid, role]);

  const items = query.data ?? (offline ? snapshots : []);
  return { items, isLoading: query.isLoading, error: offline && items.length ? null : query.error };
}

/** Переходи FSM одного замовлення через офлайн-чергу. */
export function useOrderActions(orderId: string) {
  const queue = useQueue();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const queued: MutationAction[] = queue
    .filter((item) => item.orderId === orderId && item.state !== 'failed')
    .map((item) => item.action);

  async function run(action: MutationAction, extra: Pick<NewMutation, 'reason' | 'photo'> = {}) {
    setBusy(true);
    setError(null);
    try {
      return await mutationQueue.submit({ orderId, action, ...extra });
    } catch (err) {
      setError(err);
      return null;
    } finally {
      setBusy(false);
    }
  }

  const notice = queued.length
    ? `Очікує відправки: ${queued.map((action) => ACTION_LABELS[action].toLowerCase()).join(', ')}`
    : null;

  return { run, busy, error, queued, notice };
}

import type { QueryClient } from '@tanstack/react-query';
import type { NearbyOrder, Order, OrderStatus, ServerEvent } from '../api/types';
import { isTerminal } from '../lib/actions';
import { queryKeys } from '../lib/query-keys';
import type { SentEvent } from '../offline/queue';
import { updateSnapshotStatus } from '../offline/snapshots';

type Feed = { items: NearbyOrder[] };

export function removeFromFeed(client: QueryClient, orderId: string): void {
  client.setQueriesData<Feed>({ queryKey: queryKeys.feed }, (feed) =>
    feed ? { items: feed.items.filter((item) => item.id !== orderId) } : feed,
  );
}

/**
 * Дія з черги виконана. Викликається до того, як запис зникне з черги в UI: новий статус із
 * відповіді одразу потрапляє в кеш, інакше картка на мить повертається у старий стан і форма
 * фотозвіту перемонтовується, гублячи вибране фото.
 */
export function applySentMutation(client: QueryClient, { item, data }: SentEvent): void {
  const key = queryKeys.order(item.orderId);
  if (item.action === 'accept') {
    removeFromFeed(client, item.orderId);
    // Адреса й телефон — лише в пам'яті
    if (data) client.setQueryData(key, data as Order);
  } else {
    const result = data as { status?: OrderStatus; confirm_deadline_at?: string | null } | undefined;
    const status = result?.status;
    if (status) {
      client.setQueryData<Order>(key, (order) =>
        order && {
          ...order,
          status,
          confirm_deadline_at: result.confirm_deadline_at ?? order.confirm_deadline_at,
          private_details: isTerminal(status) ? null : order.private_details,
        },
      );
    }
  }
  for (const queryKey of [key, queryKeys.orders, queryKeys.feed]) void client.invalidateQueries({ queryKey });
}

export function applyServerEvent(client: QueryClient, userGuid: string, event: ServerEvent): void {
  const invalidate = (queryKey: readonly unknown[]) => void client.invalidateQueries({ queryKey });

  switch (event.type) {
    case 'ORDER_STATUS_CHANGED': {
      const { order_id, status } = event.payload;
      void updateSnapshotStatus(userGuid, order_id, status);
      invalidate(queryKeys.orders);
      invalidate(queryKeys.order(order_id));
      invalidate(queryKeys.disputes);
      break;
    }
    case 'NEW_NEARBY_ORDER': {
      const { order_id, ...card } = event.payload;
      // Картка з'являється одразу; опис і строк пошуку дочитуються через /orders/nearby
      client.setQueriesData<Feed>({ queryKey: queryKeys.feed }, (feed) => {
        if (!feed || feed.items.some((item) => item.id === order_id)) return feed;
        const placeholder = { id: order_id, ...card, description: null, search_expires_at: null };
        return { items: [...feed.items, placeholder].sort((a, b) => a.distance_meters - b.distance_meters) };
      });
      invalidate(queryKeys.feed);
      break;
    }
    case 'ORDER_TAKEN':
      removeFromFeed(client, event.payload.order_id);
      break;
    case 'PHONE_VERIFIED':
      invalidate(queryKeys.me);
      break;
  }
}

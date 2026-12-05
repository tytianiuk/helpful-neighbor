import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NearbyOrder } from '../api/types';
import { queryKeys } from '../lib/query-keys';
import { applySentMutation, applyServerEvent } from './apply-event';
import { parseEvent, RealtimeClient, reconnectDelay, type RealtimeHandlers } from './ws-client';

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { code: number }) => void;
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code = 1000) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

const last = () => FakeSocket.instances.at(-1)!;
let handlers: { [K in keyof RealtimeHandlers]: ReturnType<typeof vi.fn<RealtimeHandlers[K]>> };
let client: RealtimeClient;

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  handlers = { onEvent: vi.fn(), onStatus: vi.fn(), onReconnect: vi.fn(), onAuthSuspect: vi.fn() };
  client = new RealtimeClient('ws://api.test/ws/v1', 'sec_a b', handlers, FakeSocket as unknown as typeof WebSocket);
  client.start();
});
afterEach(() => {
  client.stop();
  vi.useRealTimers();
});

describe('WebSocket-клієнт', () => {
  it('передає token у query і надсилає PING_LOCATION лише у відкрите з’єднання', () => {
    expect(last().url).toBe('ws://api.test/ws/v1?token=sec_a%20b');
    expect(client.send('PING_LOCATION', { lat: 50, lng: 30 })).toBe(false);
    last().open();
    expect(client.send('PING_LOCATION', { lat: 50, lng: 30 })).toBe(true);
    expect(JSON.parse(last().sent[0]!)).toEqual({ type: 'PING_LOCATION', payload: { lat: 50, lng: 30 } });
  });

  it('перепідключається і повідомляє, що стан треба перечитати', () => {
    last().open();
    expect(handlers.onReconnect).not.toHaveBeenCalled();
    last().close(1006);
    vi.advanceTimersByTime(1_000);
    expect(FakeSocket.instances).toHaveLength(2);
    last().open();
    expect(handlers.onReconnect).toHaveBeenCalledOnce();
  });

  it('1008 та кілька невдалих спроб — перевірка сесії', () => {
    last().close(1008);
    expect(handlers.onAuthSuspect).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i += 1) {
      vi.advanceTimersByTime(30_000);
      last().close(1006);
    }
    expect(handlers.onAuthSuspect).toHaveBeenCalledTimes(2);
  });

  it('після stop не перепідключається; wake пропускає затримку', () => {
    last().close(1006);
    client.wake();
    expect(FakeSocket.instances).toHaveLength(2);
    client.stop();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('затримка зростає до 30 с, невідомі повідомлення ігноруються', () => {
    expect(reconnectDelay(0, 1)).toBe(1_000);
    expect(reconnectDelay(10, 1)).toBe(30_000);
    expect(parseEvent('не json')).toBeNull();
    expect(parseEvent('{"type":"UNKNOWN","payload":{}}')).toBeNull();
  });
});

describe('події сервера', () => {
  const item: NearbyOrder = {
    id: 'one',
    category: 'DELIVERY',
    reward_amount: 100,
    distance_meters: 900,
    description: 'x',
    search_expires_at: null,
  };
  const key = [...queryKeys.feed, 50, 30];
  const feed = (queryClient: QueryClient) => queryClient.getQueryData<{ items: NearbyOrder[] }>(key)!.items;
  const setup = () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(key, { items: [item] });
    return queryClient;
  };

  it('NEW_NEARBY_ORDER одразу додає картку без дублікатів, ORDER_TAKEN прибирає', () => {
    const queryClient = setup();
    const event = {
      type: 'NEW_NEARBY_ORDER' as const,
      payload: { order_id: 'two', category: 'PET_WALKING' as const, reward_amount: 200, distance_meters: 320 },
    };
    applyServerEvent(queryClient, 'u', event);
    applyServerEvent(queryClient, 'u', event);
    expect(feed(queryClient).map((i) => i.id)).toEqual(['two', 'one']);
    expect(feed(queryClient)[0]).toMatchObject({ description: null, reward_amount: 200 });

    applyServerEvent(queryClient, 'u', { type: 'ORDER_TAKEN', payload: { order_id: 'two' } });
    expect(feed(queryClient).map((i) => i.id)).toEqual(['one']);
  });

  it('ORDER_STATUS_CHANGED та PHONE_VERIFIED інвалідують відповідні запити', () => {
    const queryClient = setup();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    applyServerEvent(queryClient, 'u', {
      type: 'ORDER_STATUS_CHANGED',
      payload: { order_id: 'one', status: 'ACCEPTED', updated_at: new Date().toISOString() },
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.order('one') });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.orders });

    applyServerEvent(queryClient, 'u', {
      type: 'PHONE_VERIFIED',
      payload: { phone: '+380*******67', phone_verified: true, can_execute: true },
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.me });
  });
});

describe('виконана дія з черги', () => {
  const sent = (action: 'start' | 'confirm', data: unknown) => ({
    item: { orderId: 'one', action } as never,
    data,
  });
  const cached = () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.order('one'), {
      status: 'ACCEPTED',
      confirm_deadline_at: null,
      private_details: { exact_address: 'a', customer_phone: null },
    });
    return queryClient;
  };

  it('статус із відповіді потрапляє в кеш синхронно', () => {
    const queryClient = cached();
    applySentMutation(queryClient, sent('start', { id: 'one', status: 'IN_PROGRESS' }));
    expect(queryClient.getQueryData(queryKeys.order('one'))).toMatchObject({
      status: 'IN_PROGRESS',
      private_details: { exact_address: 'a' },
    });
  });

  it('термінальний статус прибирає адресу з пам’яті', () => {
    const queryClient = cached();
    applySentMutation(queryClient, sent('confirm', { id: 'one', status: 'COMPLETED' }));
    expect(queryClient.getQueryData(queryKeys.order('one'))).toMatchObject({ status: 'COMPLETED', private_details: null });
  });
});

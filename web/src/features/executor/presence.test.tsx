import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore } from '../../auth/session-store';
import { apiError, mockFetch, signIn, type Reply } from '../../test/helpers';
import { PresenceProvider, usePresence } from './PresenceProvider';
import { stubGeolocation } from '../../test/geolocation';

const realtime = { ping: vi.fn(() => true), onReconnect: vi.fn((_: () => void) => () => undefined) };
const auth = { user: { user_guid: 'u', can_execute: true, is_moderator: false } };
vi.mock('../../auth/AuthProvider', () => ({ useAuth: () => auth }));
vi.mock('../../realtime/RealtimeProvider', () => ({ useRealtime: () => realtime }));

const wrapper = ({ children }: { children: ReactNode }) => <PresenceProvider>{children}</PresenceProvider>;
const point = { lat: 50.4501, lng: 30.5234 };

beforeEach(() => {
  vi.useFakeTimers();
  realtime.ping.mockReset().mockReturnValue(true);
  signIn();
  stubGeolocation(point);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStore.clear();
});

async function goOnline(reply: Reply = { body: { status: 'ONLINE', ttl_seconds: 30 } }) {
  const calls = mockFetch(() => reply);
  const hook = renderHook(usePresence, { wrapper });
  await act(() => hook.result.current.goOnline());
  return { calls, hook };
}

describe('присутність виконавця', () => {
  it('PUT ONLINE, далі PING_LOCATION кожні 10 с до виходу з лінії', async () => {
    const { calls, hook } = await goOnline();
    expect(calls[0]).toMatchObject({ method: 'PUT', path: '/executor/status', body: { status: 'ONLINE', ...point } });
    expect(hook.result.current.online).toBe(true);

    await act(() => vi.advanceTimersByTimeAsync(9_999));
    expect(realtime.ping).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(20_001));
    expect(realtime.ping).toHaveBeenCalledTimes(3);
    expect(realtime.ping).toHaveBeenLastCalledWith(point.lat, point.lng);

    await act(() => hook.result.current.goOffline());
    expect(calls.at(-1)!.body).toEqual({ status: 'OFFLINE' });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(realtime.ping).toHaveBeenCalledTimes(3);
  });

  it('без WebSocket — HTTP-фолбек', async () => {
    realtime.ping.mockReturnValue(false);
    const { calls } = await goOnline();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/executor/location', body: point });
  });

  it('після сну понад TTL повторює PUT ONLINE замість пінга', async () => {
    const { calls } = await goOnline();
    vi.setSystemTime(Date.now() + 60_000);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.method).toBe('PUT');
    expect(realtime.ping).not.toHaveBeenCalled();
  });

  it('без підтвердженого телефону лишається офлайн', async () => {
    const { hook } = await goOnline(apiError(422, 'EXECUTOR_NOT_VERIFIED'));
    expect(hook.result.current.online).toBe(false);
    expect(hook.result.current.error).toBe('EXECUTOR_NOT_VERIFIED');
  });

  it('вихід в офлайн, поки визначаються координати, скасовує вихід на лінію', async () => {
    const geo = stubGeolocation(point);
    let answer!: PositionCallback;
    geo.getCurrentPosition.mockImplementation((ok) => void (answer = ok));
    const calls = mockFetch(() => ({ body: { status: 'OFFLINE' } }));
    const hook = renderHook(usePresence, { wrapper });

    let pending!: Promise<void>;
    act(() => void (pending = hook.result.current.locate()));
    await act(() => hook.result.current.goOffline());
    await act(async () => {
      answer({ coords: { latitude: point.lat, longitude: point.lng } } as GeolocationPosition);
      await pending;
    });

    expect(calls.map((c) => c.body)).toEqual([{ status: 'OFFLINE' }]);
    expect(hook.result.current).toMatchObject({ online: false, busy: false, tracking: false });
  });
});

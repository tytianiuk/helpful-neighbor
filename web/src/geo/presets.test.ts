import { afterEach, describe, expect, it, vi } from 'vitest';
import { currentPosition } from './presets';

afterEach(() => vi.unstubAllGlobals());

/** Кожен виклик getCurrentPosition отримує наступну відповідь: координати або код помилки. */
function stubReplies(...replies: ({ lat: number; lng: number } | number)[]) {
  const getCurrentPosition = vi.fn((ok: PositionCallback, fail: PositionErrorCallback, _options?: PositionOptions) => {
    const reply = replies.shift()!;
    if (typeof reply === 'number') fail({ code: reply } as GeolocationPositionError);
    else ok({ coords: { latitude: reply.lat, longitude: reply.lng } } as GeolocationPosition);
  });
  vi.stubGlobal('navigator', { geolocation: { getCurrentPosition } });
  return getCurrentPosition;
}

describe('currentPosition', () => {
  it.each([
    ['позиція недоступна', 2],
    ['тайм-аут', 3],
  ])('%s з високою точністю — повтор зі звичайною', async (_name, code) => {
    const read = stubReplies(code, { lat: 50.45, lng: 30.52 });
    await expect(currentPosition()).resolves.toEqual({ lat: 50.45, lng: 30.52 });
    expect(read.mock.calls.map((call) => call[2]!.enableHighAccuracy)).toEqual([true, false]);
  });

  it('заборона доступу — без повтору, з поясненням', async () => {
    const read = stubReplies(1);
    await expect(currentPosition()).rejects.toThrow('Доступ до геолокації заборонено');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('обидві спроби невдалі', async () => {
    stubReplies(3, 2);
    await expect(currentPosition()).rejects.toThrow('Не вдалося визначити місцезнаходження');
  });
});

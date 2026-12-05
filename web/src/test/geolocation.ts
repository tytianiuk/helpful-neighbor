import { vi } from 'vitest';
import type { Point } from '../geo/presets';

/** Геолокація пристрою; point = null — доступ заборонено. */
export function stubGeolocation(point: Point | null) {
  const reply = (ok: PositionCallback, fail?: PositionErrorCallback | null) => {
    if (point) ok({ coords: { latitude: point.lat, longitude: point.lng } } as GeolocationPosition);
    else fail?.({ code: 1 } as GeolocationPositionError);
  };
  const geolocation = {
    getCurrentPosition: vi.fn(reply),
    watchPosition: vi.fn((_ok: PositionCallback, _fail?: PositionErrorCallback | null) => 1),
    clearWatch: vi.fn(),
  };
  vi.stubGlobal('navigator', { onLine: true, geolocation });
  return geolocation;
}

export interface Point {
  lat: number;
  lng: number;
}

export interface Preset extends Point {
  id: string;
  label: string;
}

export const KYIV_PRESETS: Preset[] = [
  { id: 'kpi', label: 'КПІ, Політехнічна', lat: 50.4488, lng: 30.4572 },
  { id: 'khreshchatyk', label: 'Хрещатик', lat: 50.4474, lng: 30.5228 },
  { id: 'podil', label: 'Поділ, Контрактова пл.', lat: 50.4658, lng: 30.5153 },
  { id: 'obolon', label: 'Оболонь', lat: 50.5012, lng: 30.4979 },
  { id: 'pozniaky', label: 'Позняки', lat: 50.3982, lng: 30.6344 },
];

export const KYIV_CENTER: Point = { lat: 50.4501, lng: 30.5234 };

/** Округлена точка замовлення; її немає в офлайн-знімку та в картці з NEW_NEARBY_ORDER. */
export function pointOf({ approx_lat, approx_lng }: { approx_lat?: number; approx_lng?: number }): Point | null {
  return approx_lat === undefined || approx_lng === undefined ? null : { lat: approx_lat, lng: approx_lng };
}

/** Межі координат бекенду (Redis GEO). */
export function isValidPoint({ lat, lng }: Point): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 85.05112878 && Math.abs(lng) <= 180;
}

export function currentPosition(): Promise<Point> {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('Геолокація недоступна'));
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve({ lat: coords.latitude, lng: coords.longitude }),
      () => reject(new Error('Не вдалося визначити місцезнаходження')),
      { enableHighAccuracy: true, timeout: 10_000 },
    );
  });
}

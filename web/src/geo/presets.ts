export interface Point {
  lat: number;
  lng: number;
}

export const KYIV_CENTER: Point = { lat: 50.4501, lng: 30.5234 };

/** Округлена точка замовлення; її немає в офлайн-знімку та в картці з NEW_NEARBY_ORDER. */
export function pointOf({ approx_lat, approx_lng }: { approx_lat?: number; approx_lng?: number }): Point | null {
  return approx_lat === undefined || approx_lng === undefined ? null : { lat: approx_lat, lng: approx_lng };
}

/** Межі координат бекенду (Redis GEO). */
export function isValidPoint({ lat, lng }: Point): boolean {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 85.05112878 && Math.abs(lng) <= 180;
}

const PERMISSION_DENIED = 1;

function readPosition(options: PositionOptions): Promise<Point> {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve({ lat: coords.latitude, lng: coords.longitude }),
      reject,
      options,
    );
  });
}

/** Пристрій без GPS часто не дає високої точності, тому друга спроба — за мережею. */
export async function currentPosition(): Promise<Point> {
  if (!navigator.geolocation) throw new Error('Геолокація недоступна');
  try {
    return await readPosition({ enableHighAccuracy: true, timeout: 10_000 }).catch((error: GeolocationPositionError) => {
      if (error.code === PERMISSION_DENIED) throw error;
      return readPosition({ enableHighAccuracy: false, timeout: 10_000, maximumAge: 60_000 });
    });
  } catch (error) {
    throw new Error(
      (error as GeolocationPositionError).code === PERMISSION_DENIED
        ? 'Доступ до геолокації заборонено. Дозвольте його для сайту (потрібен HTTPS або localhost)'
        : 'Не вдалося визначити місцезнаходження. Перевірте, чи ввімкнено геолокацію на пристрої',
    );
  }
}

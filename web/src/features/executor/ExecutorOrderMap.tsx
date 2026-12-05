import { useEffect, useRef } from 'react';
import { Marker, useMap } from 'react-leaflet';
import type { Order } from '../../api/types';
import { BaseMap } from '../../components/map/BaseMap';
import { executorIcon, orderPointIcon } from '../../components/map/icons';
import { ErrorBanner } from '../../components/ui';
import { distanceMeters } from '../../geo/distance';
import { pointOf, type Point } from '../../geo/presets';
import { formatDistance } from '../../lib/format';
import { usePresence } from './PresenceProvider';

/**
 * Підбирає масштаб під обидві точки, коли вони з'явились і коли виконавець вийшов за кадр.
 * В інших випадках вид не чіпає, щоб не збивати ручний масштаб.
 */
function KeepBothVisible({ target, position }: { target: Point; position: Point | null }) {
  const map = useMap();
  const fitted = useRef<string | null>(null);
  const { lat, lng } = target;

  useEffect(() => {
    if (!position) return;
    const key = `${lat},${lng}`;
    if (fitted.current === key && map.getBounds().contains([position.lat, position.lng])) return;
    fitted.current = key;
    map.fitBounds(
      [
        [lat, lng],
        [position.lat, position.lng],
      ],
      { padding: [48, 48], maxZoom: 17 },
    );
  }, [map, lat, lng, position]);

  return null;
}

export function ExecutorOrderMap({ order }: { order: Order }) {
  const { position, source, useGps, error } = usePresence();
  const target = pointOf(order);

  if (!target) return <p className="muted">Мапа недоступна: координати замовлення не зберігаються на пристрої.</p>;

  return (
    <section className="stack" aria-label="Мапа замовлення">
      <BaseMap label="Мапа маршруту до замовлення" center={target} zoom={16}>
        <KeepBothVisible target={target} position={position} />
        <Marker position={[target.lat, target.lng]} icon={orderPointIcon} title="Точка замовлення" />
        {position && <Marker position={[position.lat, position.lng]} icon={executorIcon} title="Виконавець" />}
      </BaseMap>
      <p className="muted">
        {position
          ? `≈ ${formatDistance(Math.round(distanceMeters(position, target) / 10) * 10)} по прямій (точка замовлення з точністю ~100 м)`
          : 'Увімкніть геолокацію, щоб побачити себе на мапі та відстань.'}
      </p>
      {source !== 'gps' && (
        <button type="button" className="button button-secondary" onClick={useGps}>
          Відстежувати мою геолокацію
        </button>
      )}
      <ErrorBanner error={error} />
    </section>
  );
}

import L from 'leaflet';
import { useEffect, useRef, useState } from 'react';
import { Circle, Marker, useMap } from 'react-leaflet';
import type { NearbyOrder } from '../../api/types';
import { BaseMap } from '../../components/map/BaseMap';
import { availableOrderIcon, executorIcon } from '../../components/map/icons';
import { distanceMeters } from '../../geo/distance';
import { pointOf, type Point } from '../../geo/presets';
import { CATEGORY_LABELS } from '../../lib/labels';
import { formatMoney } from '../../lib/money';
import { useNearbyFeed } from './useNearbyFeed';

export const SEARCH_RADIUS_METERS = 2000;
const RECENTER_METERS = 100;

/** Тримає зону пошуку в кадрі; дрібне тремтіння GPS не скидає ручний масштаб. */
function KeepArea({ position }: { position: Point }) {
  const map = useMap();
  const centered = useRef<Point | null>(null);
  useEffect(() => {
    if (centered.current && distanceMeters(centered.current, position) < RECENTER_METERS) return;
    centered.current = position;
    map.fitBounds(L.latLng(position.lat, position.lng).toBounds(SEARCH_RADIUS_METERS * 2));
  }, [map, position]);
  return null;
}

interface Props {
  position: Point;
  online: boolean;
  selectedId?: string;
  onSelect(orderId: string): void;
}

function OrderMarkers({ items, selectedId, onSelect }: Pick<Props, 'selectedId' | 'onSelect'> & { items: NearbyOrder[] }) {
  // Координати округлені, тому кілька доручень можуть мати одну точку: кліки перебирають їх по колу
  const groups = new Map<string, NearbyOrder[]>();
  for (const item of items) {
    const point = pointOf(item);
    if (!point) continue;
    const key = `${point.lat},${point.lng}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }

  return [...groups].map(([key, group]) => {
    const current = group.findIndex((item) => item.id === selectedId);
    const shown = group[Math.max(current, 0)]!;
    const point = pointOf(shown)!;
    const title =
      group.length > 1
        ? `Доступні замовлення: ${group.length}`
        : `Доступне замовлення: ${CATEGORY_LABELS[shown.category]}, ${formatMoney(shown.reward_amount)}`;
    const select = () => onSelect(group[(current + 1) % group.length]!.id);
    return (
      <Marker
        key={key}
        position={[point.lat, point.lng]}
        icon={availableOrderIcon}
        title={title}
        // Leaflet не перетворює Enter на click, хоча маркер фокусується як кнопка
        eventHandlers={{
          click: select,
          keypress: (event) => {
            if (event.originalEvent.key === 'Enter') select();
          },
        }}
      />
    );
  });
}

export function ExecutorMap({ position, online, selectedId, onSelect }: Props) {
  const [visible, setVisible] = useState(true);
  const { items } = useNearbyFeed(online ? position : null);

  return (
    <section className="stack" aria-label="Мапа виконавця">
      <div className="row between">
        <h2>Зона пошуку (2 км)</h2>
        <button type="button" className="chip" aria-pressed={visible} onClick={() => setVisible(!visible)}>
          Мапа
        </button>
      </div>
      {visible && (
        <>
          <BaseMap label="Мапа доручень поблизу" center={position} zoom={14}>
            <KeepArea position={position} />
            <Circle center={[position.lat, position.lng]} radius={SEARCH_RADIUS_METERS} interactive={false} />
            {/* Неінтерактивний: інакше перехоплює кліки по дорученнях поруч */}
            <Marker
              position={[position.lat, position.lng]}
              icon={executorIcon}
              title="Виконавець"
              interactive={false}
              keyboard={false}
            />
            <OrderMarkers items={items} selectedId={selectedId} onSelect={onSelect} />
          </BaseMap>
          {!online && <p className="muted">Вийдіть на лінію, щоб побачити доручення на мапі.</p>}
        </>
      )}
    </section>
  );
}

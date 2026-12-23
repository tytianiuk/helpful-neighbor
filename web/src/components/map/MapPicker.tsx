import type { LatLng, Marker as LeafletMarker } from 'leaflet';
import { useEffect, useRef, useState } from 'react';
import { Marker, useMap, useMapEvents } from 'react-leaflet';
import { currentPosition, isValidPoint, KYIV_CENTER, type Point } from '../../geo/presets';
import { BaseMap } from './BaseMap';
import { orderPointIcon } from './icons';

const POINT_ZOOM = 16;

interface Props {
  value: Point | null;
  onSelect(point: Point): void;
  /** Зростає з кожним натисканням «Обрати центр мапи». */
  centerRequest: number;
}

function PickerLayer({ value, onSelect, centerRequest }: Props) {
  const map = useMap();
  // Точка, яку вид уже враховує: початкова або поставлена на самій мапі
  const shown = useRef(value);
  const latest = useRef(value);
  latest.current = value;
  const touched = useRef(false);

  function pick(latlng: LatLng) {
    const { lat, lng } = latlng.wrap();
    const point = { lat, lng };
    if (!isValidPoint(point)) return;
    shown.current = point;
    onSelect(point);
  }

  useMapEvents({
    click: (event) => pick(event.latlng),
    dragstart: () => {
      touched.current = true;
    },
  });

  // Без обраної точки показуємо околиці користувача; саму точку GPS не обирає
  useEffect(() => {
    if (latest.current) return;
    let active = true;
    currentPosition().then(
      ({ lat, lng }) => {
        if (active && !latest.current && !touched.current) map.setView([lat, lng], POINT_ZOOM);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [map]);

  // Лише нове натискання: початкове значення лічильника точку не обирає
  const handledCenter = useRef(centerRequest);
  useEffect(() => {
    if (handledCenter.current === centerRequest) return;
    handledCenter.current = centerRequest;
    pick(map.getCenter());
  }, [map, centerRequest]); // eslint-disable-line react-hooks/exhaustive-deps

  // Точка ззовні (GPS) — перелітаємо. Клік і перетягування вид не смикають.
  useEffect(() => {
    if (!value || value === shown.current) return;
    shown.current = value;
    map.flyTo([value.lat, value.lng], POINT_ZOOM);
  }, [map, value]);

  return value ? (
    <Marker
      position={[value.lat, value.lng]}
      icon={orderPointIcon}
      title="Точка замовлення"
      draggable
      eventHandlers={{ dragend: (event) => pick((event.target as LeafletMarker).getLatLng()) }}
    />
  ) : null;
}

export function MapPicker(props: Props) {
  const [initial] = useState(() => props.value);
  return (
    <div className="map-picker">
      <BaseMap label="Мапа вибору точки" center={initial ?? KYIV_CENTER} zoom={initial ? POINT_ZOOM : 12}>
        <PickerLayer {...props} />
      </BaseMap>
    </div>
  );
}

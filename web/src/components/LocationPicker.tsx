import { lazy, useState } from 'react';
import type { Point } from '../geo/presets';
import { MapSlot } from './map/MapSlot';

const MapPicker = lazy(() => import('./map/MapPicker').then((m) => ({ default: m.MapPicker })));

/** Точка доручення: клік чи маркер на мапі, центр мапи (з клавіатури) або геолокація пристрою. */
export function LocationPicker(props: {
  value: Point | null;
  onSelect(point: Point): void;
  onGps(): void;
}) {
  const [centerRequest, setCenterRequest] = useState(0);

  return (
    <fieldset className="stack">
      <legend>Точка на мапі</legend>
      <MapSlot>
        <MapPicker value={props.value} onSelect={props.onSelect} centerRequest={centerRequest} />
      </MapSlot>
      <p className="muted">Торкніться мапи або перетягніть маркер. З клавіатури: зсуньте мапу стрілками й оберіть її центр.</p>
      <button type="button" className="button button-secondary" onClick={() => setCenterRequest((n) => n + 1)}>
        Обрати центр мапи
      </button>
      <button type="button" className="button button-secondary" onClick={props.onGps}>
        Використати мою геолокацію
      </button>
      <p className="muted" aria-live="polite">
        {props.value ? `Обрано: ${props.value.lat.toFixed(4)}, ${props.value.lng.toFixed(4)}` : 'Точку ще не обрано'}
      </p>
    </fieldset>
  );
}

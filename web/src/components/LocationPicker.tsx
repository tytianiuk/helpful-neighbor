import { lazy, useState } from 'react';
import { isValidPoint, KYIV_PRESETS, type Point } from '../geo/presets';
import { MapSlot } from './map/MapSlot';

const MapPicker = lazy(() => import('./map/MapPicker').then((m) => ({ default: m.MapPicker })));

/** Координати: мапа, пресет Києва, геолокація пристрою або ручне введення. */
export function LocationPicker(props: {
  value: Point | null;
  onSelect(point: Point): void;
  onGps(): void;
  gpsActive?: boolean;
  /** false — на екрані вже є інша мапа. */
  withMap?: boolean;
}) {
  const [lat, setLat] = useState('');
  const [lng, setLng] = useState('');
  const manual = { lat: Number(lat.replace(',', '.')), lng: Number(lng.replace(',', '.')) };
  const preset = KYIV_PRESETS.find((p) => p.lat === props.value?.lat && p.lng === props.value?.lng);

  return (
    <fieldset className="stack">
      <legend>Точка на мапі</legend>
      {props.withMap !== false && (
        <>
          <MapSlot>
            <MapPicker value={props.value} onSelect={props.onSelect} />
          </MapSlot>
          <p className="muted">Торкніться мапи або перетягніть маркер.</p>
        </>
      )}
      <label>
        Район Києва
        <select
          value={preset?.id ?? ''}
          onChange={(event) => {
            const next = KYIV_PRESETS.find((p) => p.id === event.target.value);
            if (next) props.onSelect({ lat: next.lat, lng: next.lng });
          }}
        >
          <option value="">— оберіть —</option>
          {KYIV_PRESETS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <button type="button" className="button button-secondary" aria-pressed={props.gpsActive} onClick={props.onGps}>
        {props.gpsActive ? '✓ Відстежую мою геолокацію' : 'Моя геолокація'}
      </button>
      <details>
        <summary>Ввести координати вручну</summary>
        <div className="row">
          <label>
            Широта
            <input inputMode="decimal" value={lat} onChange={(e) => setLat(e.target.value)} placeholder="50.4501" />
          </label>
          <label>
            Довгота
            <input inputMode="decimal" value={lng} onChange={(e) => setLng(e.target.value)} placeholder="30.5234" />
          </label>
        </div>
        <button
          type="button"
          className="button button-secondary"
          disabled={!lat || !lng || !isValidPoint(manual)}
          onClick={() => props.onSelect(manual)}
        >
          Застосувати
        </button>
      </details>
      <p className="muted" aria-live="polite">
        {props.value ? `Обрано: ${props.value.lat.toFixed(4)}, ${props.value.lng.toFixed(4)}` : 'Точку ще не обрано'}
      </p>
    </fieldset>
  );
}

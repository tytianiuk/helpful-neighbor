import 'leaflet/dist/leaflet.css';
import type { TileLayer as LeafletTileLayer } from 'leaflet';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AttributionControl, MapContainer, TileLayer, useMap } from 'react-leaflet';
import type { Point } from '../../geo/presets';
import { Notice } from '../ui';

// Публічний сервер OSM без ключів; атрибуція обов'язкова (ADR_002)
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
// target=_blank: перехід за посиланням не повинен скинути форму в PWA
const ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';

/** Контейнер міг отримати розмір уже після створення мапи. */
function FitContainer() {
  const map = useMap();
  useEffect(() => {
    map.invalidateSize();
  }, [map]);
  return null;
}

/**
 * Тайли йдуть лише в мережу (Service Worker їх не кешує). Без зв'язку мапа лишається сірою,
 * а маркери та решта застосунку працюють (nfr.md §3).
 */
export function BaseMap(props: { label: string; center: Point; zoom: number; children?: ReactNode }) {
  const tiles = useRef<LeafletTileLayer>(null);
  const [failed, setFailed] = useState(() => !navigator.onLine);

  useEffect(() => {
    const offline = () => setFailed(true);
    const online = () => {
      setFailed(false);
      tiles.current?.redraw();
    };
    window.addEventListener('offline', offline);
    window.addEventListener('online', online);
    return () => {
      window.removeEventListener('offline', offline);
      window.removeEventListener('online', online);
    };
  }, []);

  return (
    <div className="stack">
      <div className="map-wrap" role="group" aria-label={props.label}>
        <MapContainer className="map" center={[props.center.lat, props.center.lng]} zoom={props.zoom} attributionControl={false}>
          <AttributionControl prefix={false} />
          <TileLayer
            ref={tiles}
            url={TILE_URL}
            attribution={ATTRIBUTION}
            maxZoom={19}
            eventHandlers={{ tileerror: () => setFailed(true), tileload: () => setFailed(false) }}
          />
          <FitContainer />
          {props.children}
        </MapContainer>
      </div>
      <Notice>{failed ? 'Зображення мапи недоступне без мережі.' : null}</Notice>
    </div>
  );
}

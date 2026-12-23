/**
 * Заміна react-leaflet у jsdom: справжня мапа потребує розмірів і Canvas/SVG-геометрії.
 * Маркер — кнопка з title, виклики методів мапи записуються у fakeMap.
 */
import type { ReactNode } from 'react';
import { vi } from 'vitest';

type Handlers = Record<string, ((event: unknown) => void) | undefined>;

export const fakeMap = {
  setView: vi.fn(),
  flyTo: vi.fn(),
  fitBounds: vi.fn(),
  invalidateSize: vi.fn(),
  inBounds: true,
  center: { lat: 50.4501, lng: 30.5234 },
  getCenter: () => latLng(fakeMap.center.lat, fakeMap.center.lng),
  getBounds: () => ({ contains: () => fakeMap.inBounds }),
};

let mapHandlers: Handlers = {};
let tileHandlers: Handlers = {};
const markerHandlers = new Map<string, Handlers>();

export function resetMap(): void {
  for (const fn of [fakeMap.setView, fakeMap.flyTo, fakeMap.fitBounds, fakeMap.invalidateSize]) fn.mockClear();
  fakeMap.inBounds = true;
  fakeMap.center = { lat: 50.4501, lng: 30.5234 };
  mapHandlers = {};
  tileHandlers = {};
  markerHandlers.clear();
}

const latLng = (lat: number, lng: number) => ({ lat, lng, wrap: () => ({ lat, lng }) });

export const clickMap = (lat: number, lng: number) => mapHandlers.click?.({ latlng: latLng(lat, lng) });
export const dragMarker = (title: string, lat: number, lng: number) =>
  markerHandlers.get(title)?.dragend?.({ target: { getLatLng: () => latLng(lat, lng) } });
export const failTile = () => tileHandlers.tileerror?.({});

export const MapContainer = ({ children }: { children?: ReactNode }) => <div data-testid="map">{children}</div>;
export const AttributionControl = () => null;

export function TileLayer({ eventHandlers = {} }: { eventHandlers?: Handlers }) {
  tileHandlers = eventHandlers;
  return null;
}

export function Marker(props: {
  position: [number, number];
  title: string;
  interactive?: boolean;
  eventHandlers?: Handlers;
}) {
  markerHandlers.set(props.title, props.eventHandlers ?? {});
  return (
    <button
      type="button"
      data-position={props.position.join(',')}
      data-interactive={props.interactive ?? true}
      onClick={() => props.eventHandlers?.click?.({})}
      onKeyPress={(event) => props.eventHandlers?.keypress?.({ originalEvent: event })}
    >
      {props.title}
    </button>
  );
}

export const Circle = (props: { center: [number, number]; radius: number }) => (
  <div data-testid="circle" data-center={props.center.join(',')} data-radius={props.radius} />
);

export const useMap = () => fakeMap;

export function useMapEvents(handlers: Handlers) {
  mapHandlers = handlers;
  return fakeMap;
}

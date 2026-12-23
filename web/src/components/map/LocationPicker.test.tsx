import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Point } from '../../geo/presets';
import { clickMap, dragMarker, failTile, fakeMap, resetMap } from '../../test/leaflet.mock';
import { LocationPicker } from '../LocationPicker';

const GPS = { lat: 50.46, lng: 30.51 };
const onSelect = vi.fn();

function Picker() {
  const [point, setPoint] = useState<Point | null>(null);
  const select = (next: Point) => {
    onSelect(next);
    setPoint(next);
  };
  return <LocationPicker value={point} onSelect={select} onGps={() => select({ ...GPS })} />;
}

const marker = () => screen.queryByRole('button', { name: 'Точка замовлення' });

/** Мапа вантажиться лінивим чанком. */
async function renderPicker() {
  render(<Picker />);
  await screen.findByTestId('map');
}

beforeEach(() => {
  resetMap();
  onSelect.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('вибір точки на мапі', () => {
  it('клік ставить маркер, перетягування переносить; вид не смикається', async () => {
    await renderPicker();
    expect(marker()).toBeNull();

    act(() => void clickMap(50.45, 30.52));
    expect(onSelect).toHaveBeenLastCalledWith({ lat: 50.45, lng: 30.52 });
    expect(marker()!.dataset.position).toBe('50.45,30.52');

    act(() => void dragMarker('Точка замовлення', 50.47, 30.49));
    expect(onSelect).toHaveBeenLastCalledWith({ lat: 50.47, lng: 30.49 });
    expect(screen.getByText('Обрано: 50.4700, 30.4900')).toBeTruthy();
    expect(fakeMap.flyTo).not.toHaveBeenCalled();
  });

  it('координати поза межами бекенду ігноруються', async () => {
    await renderPicker();
    act(() => void clickMap(89, 30));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('немає районів Києва та ручного введення координат', async () => {
    await renderPicker();
    expect(screen.queryByLabelText('Район Києва')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Ввести координати вручну')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Застосувати' })).toBeNull();
  });

  it('«Використати мою геолокацію» перелітає на точку', async () => {
    await renderPicker();
    fireEvent.click(screen.getByRole('button', { name: 'Використати мою геолокацію' }));
    expect(marker()!.dataset.position).toBe(`${GPS.lat},${GPS.lng}`);
    expect(fakeMap.flyTo).toHaveBeenLastCalledWith([GPS.lat, GPS.lng], 16);
  });

  it('«Обрати центр мапи» обирає поточний центр, зокрема повторно, без перельоту', async () => {
    await renderPicker();
    expect(onSelect).not.toHaveBeenCalled();
    const center = screen.getByRole('button', { name: 'Обрати центр мапи' });

    fireEvent.click(center);
    expect(onSelect).toHaveBeenLastCalledWith({ lat: 50.4501, lng: 30.5234 });

    fakeMap.center = { lat: 50.48, lng: 30.55 };
    fireEvent.click(center);
    expect(onSelect).toHaveBeenLastCalledWith({ lat: 50.48, lng: 30.55 });
    expect(onSelect).toHaveBeenCalledTimes(2);
    expect(fakeMap.flyTo).not.toHaveBeenCalled();
  });

  it('без обраної точки центрується на користувачі, але точку не обирає', async () => {
    vi.stubGlobal('navigator', {
      onLine: true,
      geolocation: {
        getCurrentPosition: (ok: PositionCallback) =>
          ok({ coords: { latitude: 50.5, longitude: 30.6 } } as GeolocationPosition),
      },
    });
    await renderPicker();
    await waitFor(() => expect(fakeMap.setView).toHaveBeenCalledWith([50.5, 30.6], 16));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('без тайлів показує пояснення, а вибір точки працює', async () => {
    await renderPicker();
    act(() => void failTile());
    expect(screen.getByText('Зображення мапи недоступне без мережі.')).toBeTruthy();
    act(() => void clickMap(50.45, 30.52));
    expect(marker()).toBeTruthy();
  });
});

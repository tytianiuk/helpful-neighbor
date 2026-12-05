import { act, cleanup, render, screen } from '@testing-library/react';
import { lazy, type ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MapSlot } from './MapSlot';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function deferredMap() {
  let resolve!: () => void;
  let reject!: () => void;
  const Map = lazy(
    () =>
      new Promise<{ default: ComponentType }>((ok, fail) => {
        resolve = () => ok({ default: () => <p>мапа</p> });
        reject = () => fail(new TypeError('Failed to fetch dynamically imported module'));
      }),
  );
  render(
    <>
      <MapSlot>
        <Map />
      </MapSlot>
      <p>решта сторінки</p>
    </>,
  );
  return { resolve: () => act(async () => resolve()), reject: () => act(async () => reject()) };
}

describe('лінива мапа', () => {
  it('плейсхолдер, доки чанк вантажиться, потім мапа', async () => {
    const chunk = deferredMap();
    expect(screen.getByRole('status').textContent).toBe('Завантаження мапи…');

    await chunk.resolve();
    expect(screen.getByText('мапа')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('чанк не завантажився: пояснення, решта сторінки жива', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const chunk = deferredMap();

    await chunk.reject();
    expect(screen.getByRole('status').textContent).toMatch(/Не вдалося завантажити мапу/);
    expect(screen.getByText('решта сторінки')).toBeTruthy();
  });
});

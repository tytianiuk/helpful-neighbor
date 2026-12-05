import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore } from '../../auth/session-store';
import { stubGeolocation } from '../../test/geolocation';
import { resetMap } from '../../test/leaflet.mock';
import { mockFetch, signIn, USER, type Call } from '../../test/helpers';
import { ExecutorPage } from './ExecutorPage';
import { PresenceProvider } from './PresenceProvider';

const HERE = { lat: 50.4501, lng: 30.5234 };
const auth = { user: { user_guid: USER, can_execute: true, is_moderator: false } };
const realtime = { ping: () => true, onReconnect: () => () => undefined };
vi.mock('../../auth/AuthProvider', () => ({ useAuth: () => auth }));
vi.mock('../../realtime/RealtimeProvider', () => ({ useRealtime: () => realtime }));

function renderPage() {
  const calls = mockFetch((call) => ({
    body: call.path === '/executor/status' ? { status: 'ONLINE', ttl_seconds: 30 } : { items: [] },
  }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PresenceProvider>
          <ExecutorPage />
        </PresenceProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return calls;
}

const statusBodies = (calls: Call[]) => calls.filter((c) => c.path === '/executor/status').map((c) => c.body);
const toggle = () => screen.getByRole('switch');
const gpsButton = () => screen.getByRole('button', { name: /мою геолокацію/ });
const checked = () => toggle().getAttribute('aria-checked');

beforeEach(() => {
  resetMap();
  signIn();
});
afterEach(() => {
  cleanup();
  sessionStore.clear();
  vi.unstubAllGlobals();
});

describe('статус і геолокація виконавця', () => {
  it('кнопка геолокації одразу виводить онлайн; перемикач — в офлайн і назад', async () => {
    const geo = stubGeolocation(HERE);
    const calls = renderPage();

    fireEvent.click(gpsButton());
    await waitFor(() => expect(checked()).toBe('true'));
    expect(statusBodies(calls)).toEqual([{ status: 'ONLINE', ...HERE }]);
    expect(geo.watchPosition).toHaveBeenCalledTimes(1);
    expect(gpsButton().textContent).toBe('✓ Відстежую мою геолокацію');

    fireEvent.click(toggle());
    await waitFor(() => expect(statusBodies(calls).at(-1)).toEqual({ status: 'OFFLINE' }));
    expect(checked()).toBe('false');
    expect(geo.clearWatch).toHaveBeenCalledWith(1);
    expect(gpsButton().textContent).toBe('Використати мою геолокацію');

    // Координати вже є — повторно пристрій не питаємо, відстеження відновлюється
    await waitFor(() => expect((toggle() as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(toggle());
    await waitFor(() => expect(checked()).toBe('true'));
    expect(statusBodies(calls).at(-1)).toEqual({ status: 'ONLINE', ...HERE });
    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(geo.watchPosition).toHaveBeenCalledTimes(2);
  });

  it('перемикач без координат сам запускає геолокацію', async () => {
    const geo = stubGeolocation(HERE);
    const calls = renderPage();

    fireEvent.click(toggle());
    await waitFor(() => expect(checked()).toBe('true'));
    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(statusBodies(calls)).toEqual([{ status: 'ONLINE', ...HERE }]);
  });

  it.each([
    ['заборонена', () => void stubGeolocation(null)],
    ['відсутня в браузері', () => void vi.stubGlobal('navigator', { onLine: true })],
  ])('геолокація %s — повідомлення, статус лишається офлайн', async (_, stub) => {
    stub();
    const calls = renderPage();

    fireEvent.click(gpsButton());
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Доступ до геолокації заборонено або недоступний у браузері',
    );
    expect(checked()).toBe('false');
    expect(statusBodies(calls)).toEqual([]);
  });

  it('немає вибору району та ручних координат', () => {
    stubGeolocation(HERE);
    renderPage();

    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('Ввести координати вручну')).toBeNull();
  });
});

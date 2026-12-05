import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NearbyOrder, Order } from '../../api/types';
import { sessionStore } from '../../auth/session-store';
import { fakeMap, resetMap } from '../../test/leaflet.mock';
import { mockFetch, signIn, USER } from '../../test/helpers';
import { ExecutorOrderMap } from './ExecutorOrderMap';
import { ExecutorPage } from './ExecutorPage';

const HERE = { lat: 50.4501, lng: 30.5234 };
const presence = {
  online: true,
  busy: false,
  error: null,
  position: HERE as { lat: number; lng: number } | null,
  source: 'manual' as 'manual' | 'gps',
  useGps: vi.fn(),
  setManual: vi.fn(),
  goOnline: vi.fn(),
  goOffline: vi.fn(),
};
vi.mock('./PresenceProvider', () => ({ usePresence: () => presence }));
vi.mock('../../auth/AuthProvider', () => ({
  useAuth: () => ({ user: { user_guid: USER, can_execute: true, is_moderator: false } }),
}));

const nearby = (id: string, description: string, lat: number): NearbyOrder => ({
  id,
  category: 'DELIVERY',
  reward_amount: 15000,
  distance_meters: 300,
  approx_lat: lat,
  approx_lng: 30.523,
  description,
  search_expires_at: null,
});

function renderPage(items: NearbyOrder[]) {
  const calls = mockFetch((call) => ({ body: { items: call.path.startsWith('/orders/nearby') ? items : [] } }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ExecutorPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return calls;
}

const markers = () => screen.queryAllByRole('button', { name: /^Доступн/ });
const card = (text: string) => screen.getByText(text).closest('li')!;

beforeEach(() => {
  resetMap();
  signIn();
  Object.assign(presence, { online: true, position: HERE, source: 'manual' });
  presence.useGps.mockClear();
});
afterEach(() => {
  cleanup();
  sessionStore.clear();
  vi.unstubAllGlobals();
});

describe('мапа стрічки виконавця', () => {
  it('позиція, коло 2000 м і маркери доручень; клік підсвічує картку', async () => {
    renderPage([nearby('o1', 'Купити хліб', 50.451), nearby('o2', 'Вигуляти пса', 50.455)]);

    await waitFor(() => expect(markers()).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Виконавець' }).dataset.position).toBe('50.4501,30.5234');
    expect(screen.getByTestId('circle').dataset.radius).toBe('2000');
    // Маркер виконавця не перекриває кліки по дорученнях
    expect(screen.getByRole('button', { name: 'Виконавець' }).dataset.interactive).toBe('false');
    // fitBounds викликається в ефекті, який може відстати від появи маркерів
    await waitFor(() => expect(fakeMap.fitBounds).toHaveBeenCalledTimes(1));

    fireEvent.click(markers()[1]!);
    expect(card('Вигуляти пса').getAttribute('aria-current')).toBe('true');
    expect(card('Купити хліб').getAttribute('aria-current')).toBeNull();
    expect(document.activeElement).toBe(card('Вигуляти пса'));

    fireEvent.keyPress(markers()[0]!, { key: 'Enter', charCode: 13 });
    expect(card('Купити хліб').getAttribute('aria-current')).toBe('true');
  });

  it('доручення з однаковою округленою точкою перебираються кліками', async () => {
    renderPage([nearby('o1', 'Купити хліб', 50.451), nearby('o2', 'Вигуляти пса', 50.451)]);
    const group = await screen.findByRole('button', { name: 'Доступні замовлення: 2' });

    fireEvent.click(group);
    expect(card('Купити хліб').getAttribute('aria-current')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Доступні замовлення: 2' }));
    expect(card('Вигуляти пса').getAttribute('aria-current')).toBe('true');
  });

  it('офлайн: лише власна позиція, стрічка не запитується; мапу можна сховати', async () => {
    presence.online = false;
    const calls = renderPage([nearby('o1', 'Купити хліб', 50.451)]);

    expect(await screen.findByRole('button', { name: 'Виконавець' })).toBeTruthy();
    expect(markers()).toHaveLength(0);
    expect(calls.some((c) => c.path.startsWith('/orders/nearby'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Мапа' }));
    expect(screen.queryByTestId('map')).toBeNull();
  });
});

const order: Order = {
  id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  customer_guid: 'c',
  executor_guid: USER,
  category: 'DELIVERY',
  description: 'd',
  reward_amount: 100,
  status: 'ACCEPTED',
  approx_lat: 50.451,
  approx_lng: 30.523,
  photo_url: null,
  private_details: null,
  confirm_deadline_at: null,
};

describe('мапа замовлення', () => {
  it('обидва маркери, fitBounds і відстань; позиція оновлюється при русі', () => {
    const { rerender } = render(<ExecutorOrderMap order={order} />);
    const executor = () => screen.getByRole('button', { name: 'Виконавець' });

    expect(screen.getByRole('button', { name: 'Точка замовлення' }).dataset.position).toBe('50.451,30.523');
    expect(executor().dataset.position).toBe('50.4501,30.5234');
    expect(screen.getByText(/≈ 100 м по прямій/)).toBeTruthy();
    expect(fakeMap.fitBounds).toHaveBeenCalledWith(
      [
        [50.451, 30.523],
        [50.4501, 30.5234],
      ],
      expect.anything(),
    );

    presence.position = { lat: 50.46, lng: 30.523 };
    rerender(<ExecutorOrderMap order={order} />);
    expect(executor().dataset.position).toBe('50.46,30.523');
    expect(screen.getByText(/≈ 1,0 км по прямій/)).toBeTruthy();
    // Обидві точки ще в кадрі — масштаб користувача не чіпаємо
    expect(fakeMap.fitBounds).toHaveBeenCalledTimes(1);

    fakeMap.inBounds = false;
    presence.position = { lat: 50.48, lng: 30.523 };
    rerender(<ExecutorOrderMap order={order} />);
    expect(fakeMap.fitBounds).toHaveBeenCalledTimes(2);
  });

  it('без позиції — лише точка замовлення та кнопка геолокації', () => {
    presence.position = null;
    render(<ExecutorOrderMap order={order} />);
    expect(screen.queryByRole('button', { name: 'Виконавець' })).toBeNull();
    expect(fakeMap.fitBounds).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Відстежувати мою геолокацію' }));
    expect(presence.useGps).toHaveBeenCalled();
  });

  it('офлайн-знімок без координат — пояснення замість мапи', () => {
    render(<ExecutorOrderMap order={{ ...order, approx_lat: undefined, approx_lng: undefined }} />);
    expect(screen.queryByTestId('map')).toBeNull();
    expect(screen.getByText(/Мапа недоступна/)).toBeTruthy();
  });
});

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { sessionStore } from './auth/session-store';
import { clearLocalData } from './offline/db';
import { clickMap, resetMap } from './test/leaflet.mock';
import { apiError, mockFetch, signIn, USER, type Call, type Reply } from './test/helpers';

class SilentSocket {
  readyState = 0;
  close() {}
  send() {}
}

const profile = {
  user_guid: USER,
  full_name: 'Олена Коваленко',
  phone: null,
  phone_verified: false,
  home_address: null,
  can_execute: false,
  is_moderator: false,
};

function server(extra: (call: Call) => Reply | undefined = () => undefined) {
  return mockFetch(
    (call) => extra(call) ?? (call.path === '/me' ? { body: profile } : { body: { items: [] } }),
  );
}

beforeEach(async () => {
  await clearLocalData();
  vi.stubGlobal('WebSocket', SilentSocket);
  resetMap();
  window.history.pushState({}, '', '/');
});
afterEach(() => {
  cleanup();
  sessionStore.clear();
  vi.unstubAllGlobals();
});

describe('застосунок', () => {
  it('без сесії — вхід; dev-поле обмінює ID Token на session_token', async () => {
    const calls = server((call) =>
      call.path === '/auth/google'
        ? {
            body: {
              session_token: 'sec_new',
              expires_in: 600,
              user: { user_guid: USER, can_execute: false, is_moderator: false },
            },
          }
        : undefined,
    );
    render(<App />);
    fireEvent.change(screen.getByLabelText('DEV: Google ID Token'), { target: { value: ' jwt-token ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Увійти з токеном' }));

    expect(await screen.findByRole('heading', { name: 'Мої замовлення' })).toBeTruthy();
    expect(calls[0]).toMatchObject({ path: '/auth/google', body: { id_token: 'jwt-token' } });
    expect(calls[0]!.headers.Authorization).toBeUndefined();
    expect(sessionStore.get()?.token).toBe('sec_new');
  });

  it('панель модератора лише при is_moderator', async () => {
    signIn();
    server((call) => (call.path === '/me' ? { body: { ...profile, is_moderator: true } } : undefined));
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Модератор' })).toBeTruthy();
  });

  it('звичайний користувач не бачить панелі та не потрапляє на її маршрут', async () => {
    signIn();
    server();
    window.history.pushState({}, '', '/moderator');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Мої замовлення' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Модератор' })).toBeNull();
  });

  it('видалення акаунта: 409 показується без виходу, 204 завершує сесію', async () => {
    signIn();
    let disputed = true;
    server((call) => {
      if (call.method !== 'DELETE') return undefined;
      return disputed ? apiError(409, 'ACTIVE_DISPUTE_EXISTS') : { status: 204 };
    });
    window.history.pushState({}, '', '/profile');
    render(<App />);

    const remove = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Видалити акаунт' }));
      fireEvent.click(screen.getByRole('button', { name: 'Видалити назавжди' }));
    };
    await remove();
    expect((await screen.findByRole('alert')).textContent).toBe('ACTIVE_DISPUTE_EXISTS');
    expect(sessionStore.get()).not.toBeNull();

    disputed = false;
    await remove();
    await waitFor(() => expect(sessionStore.get()).toBeNull());
    expect(await screen.findByRole('heading', { name: 'Сусід-помічник' })).toBeTruthy();
  });

  it('створення доручення: суми в копійках та Idempotency-Key', async () => {
    signIn();
    let attempts = 0;
    const calls = server((call) => {
      if (call.path === '/me') return { body: { ...profile, phone_verified: true } };
      if (call.path.startsWith('/geo/reverse')) return { body: { address: 'вулиця Політехнічна, 14, Київ' } };
      if (call.path !== '/orders') return undefined;
      attempts += 1;
      return attempts === 1 ? 'network-error' : { status: 201, body: { id: 'new-order', status: 'SEARCHING' } };
    });
    window.history.pushState({}, '', '/customer/new');
    render(<App />);
    const next = () => fireEvent.click(screen.getByRole('button', { name: 'Далі' }));
    const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

    await screen.findByRole('heading', { name: 'Нове доручення' });
    fill('Опис', 'Купити хліб');
    next();
    fill('Винагорода, грн', '150,50');
    next();
    await screen.findByTestId('map');
    act(() => void clickMap(50.4488, 30.4572));
    await waitFor(() =>
      expect((screen.getByLabelText('Точна адреса') as HTMLInputElement).value).toBe('вулиця Політехнічна, 14, Київ'),
    );
    next();
    const publish = screen.getByRole('button', { name: 'Опублікувати' });
    await waitFor(() => expect((publish as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(publish);
    await screen.findByRole('alert');
    fireEvent.click(publish);
    await waitFor(() => expect(window.location.pathname).toBe('/customer/orders/new-order'));

    const posts = calls.filter((c) => c.method === 'POST' && c.path === '/orders');
    expect(posts[0]!.body).toEqual({
      category: 'DELIVERY',
      description: 'Купити хліб',
      reward_amount: 15050,
      exact_address: 'вулиця Політехнічна, 14, Київ',
      approx_lat: 50.4488,
      approx_lng: 30.4572,
    });
    expect(posts[1]!.headers['Idempotency-Key']).toBe(posts[0]!.headers['Idempotency-Key']);
  });
});

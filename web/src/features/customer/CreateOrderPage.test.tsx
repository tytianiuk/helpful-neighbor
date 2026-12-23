import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../../auth/AuthProvider';
import { sessionStore } from '../../auth/session-store';
import { clickMap, dragMarker, resetMap } from '../../test/leaflet.mock';
import { stubGeolocation } from '../../test/geolocation';
import { apiError, mockFetch, signIn, USER, type Call, type Reply } from '../../test/helpers';
import { CreateOrderPage } from './CreateOrderPage';

const WARNING = /спочатку підтвердіть номер телефону в профілі/;
const FOUND = 'вулиця Хрещатик, 22, Київ';

const profile = (phoneVerified: boolean) => ({
  user_guid: USER,
  full_name: 'Олена Коваленко',
  phone: phoneVerified ? '+380671234567' : null,
  phone_verified: phoneVerified,
  home_address: null,
  can_execute: phoneVerified,
  is_moderator: false,
});

function server(
  options: { verified?: boolean; geo?: (call: Call) => Reply | Promise<Reply>; orders?: () => Reply } = {},
) {
  const { verified = true, geo = () => ({ body: { address: FOUND } }), orders } = options;
  return mockFetch((call) => {
    if (call.path.startsWith('/geo/reverse')) return geo(call);
    if (call.path === '/orders' && orders) return orders();
    return { body: profile(verified) };
  });
}

function renderPage() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AuthProvider>
        <MemoryRouter initialEntries={['/customer/new']}>
          <Routes>
            <Route path="/customer/new" element={<CreateOrderPage />} />
            <Route path="/profile" element={<p>сторінка профілю</p>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

const next = () => fireEvent.click(screen.getByRole('button', { name: 'Далі' }));
const fill = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const address = () => screen.getByLabelText('Точна адреса') as HTMLInputElement;
const click = (lat: number, lng: number) => act(() => void clickMap(lat, lng));

async function openAddressStep() {
  renderPage();
  fill('Опис', 'Купити хліб');
  next();
  fill(/Винагорода/, '150');
  next();
  await screen.findByTestId('map');
}

beforeEach(() => {
  resetMap();
  signIn();
});
afterEach(() => {
  cleanup();
  sessionStore.clear();
  vi.unstubAllGlobals();
});

describe('форма доручення: локація та адреса', () => {
  it('немає районів Києва та ручних інпутів координат', async () => {
    server();
    await openAddressStep();
    expect(screen.queryByLabelText('Район Києва')).toBeNull();
    expect(screen.queryByLabelText('Широта')).toBeNull();
    expect(screen.queryByLabelText('Довгота')).toBeNull();
    expect(screen.queryByText('Ввести координати вручну')).toBeNull();
  });

  it('клік по мапі підставляє знайдену адресу; поле лишається редагованим', async () => {
    const calls = server();
    await openAddressStep();
    click(50.4474, 30.5228);

    await waitFor(() => expect(address().value).toBe(FOUND));
    expect(calls.some((c) => c.path === '/geo/reverse?lat=50.4474&lng=30.5228')).toBe(true);
    expect(address().readOnly || address().disabled).toBe(false);
    fill('Точна адреса', `${FOUND}, кв. 48`);
    expect(address().value).toBe(`${FOUND}, кв. 48`);
  });

  it('геолокація теж шукає адресу', async () => {
    const calls = server();
    await openAddressStep();
    // Лише після завантаження мапи: Leaflet під час імпорту читає navigator.userAgent
    stubGeolocation({ lat: 50.46, lng: 30.51 });
    fireEvent.click(screen.getByRole('button', { name: 'Використати мою геолокацію' }));

    await waitFor(() => expect(address().value).toBe(FOUND));
    expect(calls.some((c) => c.path === '/geo/reverse?lat=50.46&lng=30.51')).toBe(true);
  });

  it('нова точка замінює попереднє автозаповнення, але не власний текст', async () => {
    server({ geo: (call) => ({ body: { address: call.path.includes('lat=50.41') ? 'Перша, 1' : 'Друга, 2' } }) });
    await openAddressStep();
    click(50.41, 30.5);
    await waitFor(() => expect(address().value).toBe('Перша, 1'));
    act(() => void dragMarker('Точка замовлення', 50.42, 30.5));
    await waitFor(() => expect(address().value).toBe('Друга, 2'));

    fill('Точна адреса', 'Друга, 2, консьєржу віддати');
    click(50.41, 30.5);
    await waitFor(() => expect(screen.queryByText('Шукаємо адресу…')).toBeNull());
    expect(address().value).toBe('Друга, 2, консьєржу віддати');
  });

  it('запізніла відповідь для попередньої точки ігнорується', async () => {
    let releaseFirst!: (reply: Reply) => void;
    server({
      geo: (call) =>
        call.path.includes('lat=50.41')
          ? new Promise<Reply>((resolve) => (releaseFirst = resolve))
          : { body: { address: 'Нова, 2' } },
    });
    await openAddressStep();
    click(50.41, 30.5);
    click(50.42, 30.5);
    await waitFor(() => expect(address().value).toBe('Нова, 2'));

    await act(async () => releaseFirst({ body: { address: 'Стара, 1' } }));
    expect(address().value).toBe('Нова, 2');
  });

  it.each<[string, Reply]>([
    ['адресу не знайдено', { body: { address: null } }],
    ['ліміт запитів', apiError(429, 'RATE_LIMITED')],
    ['немає мережі', 'network-error'],
  ])('%s — поле порожнє, форма не блокується', async (_name, reply) => {
    server({ geo: () => reply });
    await openAddressStep();
    click(50.45, 30.52);
    await waitFor(() => expect(screen.queryByText('Шукаємо адресу…')).toBeNull());

    expect(address().value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
    fill('Точна адреса', 'біля входу в парк');
    next();
    expect(screen.getByRole('button', { name: 'Опублікувати' })).toBeTruthy();
  });
});

describe('форма доручення: підтверджений телефон', () => {
  it('без підтвердження форми немає; є попередження та перехід у «Профіль»', async () => {
    const calls = server({ verified: false });
    renderPage();

    expect(await screen.findByText(WARNING)).toBeTruthy();
    expect(screen.queryByLabelText('Опис')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Далі' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Перейти в «Профіль»' }));
    expect(screen.getByText('сторінка профілю')).toBeTruthy();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('профіль не завантажився — публікація вимкнена без хибного попередження', async () => {
    mockFetch((call) => (call.path === '/me' ? 'network-error' : { body: { address: FOUND } }));
    await openAddressStep();
    click(50.45, 30.52);
    await waitFor(() => expect(address().value).toBe(FOUND));
    next();

    expect(await screen.findByText('Не вдалося перевірити, чи підтверджено телефон.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Опублікувати' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(WARNING)).toBeNull();
  });

  it('PHONE_NOT_VERIFIED від API показує те саме попередження', async () => {
    server({ orders: () => apiError(403, 'PHONE_NOT_VERIFIED') });
    await openAddressStep();
    click(50.45, 30.52);
    await waitFor(() => expect(address().value).toBe(FOUND));
    next();
    const publish = screen.getByRole('button', { name: 'Опублікувати' }) as HTMLButtonElement;
    await waitFor(() => expect(publish.disabled).toBe(false));
    fireEvent.click(publish);

    expect(await screen.findByText(WARNING)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Перейти в «Профіль»' })).toBeTruthy();
  });
});

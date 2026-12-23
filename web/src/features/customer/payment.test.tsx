import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Order } from '../../api/types';
import { checkout } from '../../lib/checkout';
import { mockFetch, signIn, USER } from '../../test/helpers';
import { CreateOrderPage } from './CreateOrderPage';
import { PaymentPanel } from './PaymentPanel';

vi.mock('../../components/LocationPicker', () => ({
  LocationPicker: ({ onSelect }: { onSelect(point: { lat: number; lng: number }): void }) => (
    <button type="button" onClick={() => onSelect({ lat: 50.45, lng: 30.52 })}>
      точка
    </button>
  ),
}));

const ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const URL_CHECKOUT = 'https://checkout.stripe.com/c/pay/cs_test_1';

beforeEach(() => {
  signIn();
  vi.spyOn(checkout, 'assign').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

function renderAt(path: string, element: React.ReactNode) {
  render(
    <QueryClientProvider client={client()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/customer/new" element={element} />
          <Route path="/customer/orders/:id" element={<p>картка замовлення</p>} />
          <Route path="/pay" element={element} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function publish(response: object) {
  mockFetch((call) =>
    call.path === '/me'
      ? { body: { phone_verified: true } }
      : { status: 201, body: { id: ID, reward_amount: 15_000, ...response } },
  );
  renderAt('/customer/new', <CreateOrderPage />);
  const next = () => fireEvent.click(screen.getByRole('button', { name: 'Далі' }));
  fireEvent.change(screen.getByLabelText('Опис'), { target: { value: 'Хліб' } });
  next();
  fireEvent.change(screen.getByLabelText(/Винагорода/), { target: { value: '150' } });
  next();
  fireEvent.change(screen.getByLabelText('Точна адреса'), { target: { value: 'вул. Тестова, 1' } });
  fireEvent.click(screen.getByRole('button', { name: 'точка' }));
  next();
  const submit = screen.getByRole('button', { name: 'Опублікувати' }) as HTMLButtonElement;
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
}

describe('створення доручення', () => {
  it('синхронний mock: одразу картка замовлення без редіректу', async () => {
    await publish({ status: 'SEARCHING' });
    expect(await screen.findByText('картка замовлення')).toBeTruthy();
    expect(checkout.assign).not.toHaveBeenCalled();
  });

  it('PENDING_PAYMENT з checkout_url: перехід на сторінку оплати', async () => {
    await publish({ status: 'PENDING_PAYMENT', payment: { checkout_url: URL_CHECKOUT, mock: false } });
    await waitFor(() => expect(checkout.assign).toHaveBeenCalledWith(URL_CHECKOUT));
    expect(screen.queryByText('картка замовлення')).toBeNull();
  });

  it('async mock без посилання: картка замовлення', async () => {
    await publish({ status: 'PENDING_PAYMENT', payment: { checkout_url: null, mock: true } });
    expect(await screen.findByText('картка замовлення')).toBeTruthy();
  });
});

describe('PaymentPanel', () => {
  const order = (payment: Order['payment']): Order => ({
    id: ID,
    customer_guid: USER,
    executor_guid: null,
    category: 'DELIVERY',
    description: 'd',
    reward_amount: 15_000,
    status: 'PENDING_PAYMENT',
    photo_url: null,
    private_details: null,
    confirm_deadline_at: null,
    ...(payment ? { payment } : {}),
  });

  it('кнопка «Оплатити» веде на Checkout; після повернення є пояснення', () => {
    renderAt('/pay?payment=cancelled', <PaymentPanel order={order({ checkout_url: URL_CHECKOUT, mock: false })} />);
    expect(screen.getByRole('status').textContent).toContain('Оплату не завершено');
    expect(screen.queryByRole('button', { name: /mock/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Оплатити' }));
    expect(checkout.assign).toHaveBeenCalledWith(URL_CHECKOUT);
  });

  it('mock: кнопка надсилає результат оплати', async () => {
    const calls = mockFetch(() => ({ body: { id: ID, status: 'SEARCHING' } }));
    renderAt('/pay', <PaymentPanel order={order({ checkout_url: null, mock: true })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Оплатити (mock)' }));
    await waitFor(() =>
      expect(calls[0]).toMatchObject({
        method: 'POST',
        path: `/orders/${ID}/mock-payment`,
        body: { outcome: 'succeeded' },
      }),
    );
  });

  it('не https-посилання не відкривається', () => {
    expect(checkout.redirect('javascript:alert(1)')).toBe(false);
    expect(checkout.assign).not.toHaveBeenCalled();
  });
});

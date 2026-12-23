import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Dispute, Order, OrderStatus } from '../../api/types';
import { sessionStore } from '../../auth/session-store';
import { applyServerEvent } from '../../realtime/apply-event';
import { mockFetch, signIn, USER } from '../../test/helpers';
import { CustomerOrderPage } from '../customer/CustomerOrderPage';
import { ExecutorOrderPage } from '../executor/ExecutorOrderPage';

vi.mock('../../auth/AuthProvider', () => ({
  useAuth: () => ({ user: { user_guid: USER, can_execute: true, is_moderator: false } }),
}));

const ORDER_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const DISPUTE_ID = 'd1e2f3a4-b5c6-7890-1234-567890abcdef';

const order = (status: OrderStatus, disputeId: string | null): Order => ({
  id: ORDER_ID,
  customer_guid: USER,
  executor_guid: 'e',
  category: 'DELIVERY',
  description: 'Купити хліб',
  reward_amount: 15_000,
  status,
  photo_url: null,
  private_details: null,
  confirm_deadline_at: null,
  dispute_id: disputeId,
});

const dispute = (patch: Partial<Dispute> = {}): Dispute => ({
  dispute_id: DISPUTE_ID,
  order_id: ORDER_ID,
  order_status: 'DISPUTED',
  opened_by_guid: USER,
  moderator_guid: null,
  reason: 'На фото інший товар',
  resolution: null,
  created_at: '2026-12-02T01:30:00Z',
  resolved_at: null,
  photo_url: null,
  ...patch,
});

/** «Сервер», стан якого тест змінює між подіями. */
const server = { order: order('DISPUTED', DISPUTE_ID), dispute: dispute() };

function renderPage(Page: () => React.ReactNode) {
  const calls = mockFetch((call) => ({
    body: call.path.startsWith('/disputes/') ? server.dispute : server.order,
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/orders/${ORDER_ID}`]}>
        <Routes>
          <Route path="/orders/:id" element={<Page />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const statusChanged = (status: OrderStatus) =>
    act(async () =>
      applyServerEvent(client, USER, {
        type: 'ORDER_STATUS_CHANGED',
        payload: { order_id: ORDER_ID, status, updated_at: '2026-12-02T02:00:00Z' },
      }),
    );
  return { calls, statusChanged };
}

const heading = () => screen.queryByRole('heading', { name: 'Деталі спору' });

beforeEach(() => {
  signIn();
  Object.assign(server, { order: order('DISPUTED', DISPUTE_ID), dispute: dispute() });
});
afterEach(() => {
  cleanup();
  sessionStore.clear();
  vi.unstubAllGlobals();
});

describe.each([
  ['замовника', CustomerOrderPage],
  ['виконавця', ExecutorOrderPage],
])('картка спору на сторінці %s', (_role, Page) => {
  it('показує причину й статус; після WS-події — вердикт без перезавантаження', async () => {
    const { statusChanged } = renderPage(Page);
    expect(await screen.findByText('На фото інший товар')).toBeTruthy();
    expect(screen.getByText('На розгляді модератора')).toBeTruthy();
    expect(screen.queryByText('Вердикт модератора')).toBeNull();

    server.order = order('CANCELLED', DISPUTE_ID);
    server.dispute = dispute({
      order_status: 'CANCELLED',
      resolution: 'REFUND_CUSTOMER',
      resolved_at: '2026-12-02T02:00:00Z',
    });
    await statusChanged('CANCELLED');

    expect(await screen.findByText('Повернути кошти замовнику')).toBeTruthy();
    expect(screen.getByText('Розгляд завершено')).toBeTruthy();
    expect(screen.queryByText('На розгляді модератора')).toBeNull();
  });

  it('з’являється, коли спір відкрили, поки сторінка відкрита', async () => {
    server.order = order('PENDING_CONFIRMATION', null);
    const { calls, statusChanged } = renderPage(Page);
    expect(await screen.findByText('Купити хліб')).toBeTruthy();
    expect(heading()).toBeNull();
    expect(calls.some((call) => call.path.startsWith('/disputes/'))).toBe(false);

    server.order = order('DISPUTED', DISPUTE_ID);
    await statusChanged('DISPUTED');

    expect(await screen.findByText('На фото інший товар')).toBeTruthy();
    expect(heading()).toBeTruthy();
  });
});

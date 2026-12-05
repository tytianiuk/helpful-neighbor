import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminDispute, Dispute } from '../../api/types';
import { sessionStore } from '../../auth/session-store';
import { apiError, mockFetch, signIn, USER } from '../../test/helpers';
import { DisputePage } from './DisputePage';

vi.mock('../../auth/AuthProvider', async () => {
  const { USER: guid } = await import('../../test/helpers');
  return { useAuth: () => ({ user: { user_guid: guid, can_execute: true, is_moderator: true } }) };
});

const ADDRESS = 'вул. Політехнічна, 14, кв. 48';

const dispute: Dispute = {
  dispute_id: 'd1e2f3a4-b5c6-7890-1234-567890abcdef',
  order_id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
  order_status: 'DISPUTED',
  opened_by_guid: 'c',
  moderator_guid: null,
  reason: 'Інший товар',
  resolution: null,
  created_at: '2026-12-05T10:00:00.000Z',
  resolved_at: null,
  photo_url: null,
};

const contacts: NonNullable<Dispute['participant_contacts']> = {
  customer: { full_name: 'Олена Замовник', phone: '+380671234567' },
  executor: { full_name: 'Петро Виконавець', phone: '+380931112233' },
  exact_address: ADDRESS,
};

const summary = (patch: Partial<AdminDispute> = {}): AdminDispute => ({
  dispute_id: dispute.dispute_id,
  order_id: dispute.order_id,
  customer_guid: 'customer-guid',
  executor_guid: 'executor-guid',
  category: 'DELIVERY',
  description: 'Купити воду',
  reward_amount: 15000,
  reason: dispute.reason,
  created_at: dispute.created_at,
  photo_url: null,
  ...patch,
});

function renderPage(body: Dispute, items: AdminDispute[] = [summary()]) {
  mockFetch((call) => {
    if (call.method === 'POST') return apiError(403, 'FORBIDDEN');
    return { body: call.path === '/admin/disputes' ? { items } : body };
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[`/moderator/disputes/${body.dispute_id}`]}>
        <Routes>
          <Route path="/moderator/disputes/:id" element={<DisputePage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const telLinks = () => [...document.querySelectorAll('a[href^="tel:"]')].map((a) => a.getAttribute('href'));

beforeEach(() => signIn());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStore.clear();
});

describe('контакти учасників у спорі', () => {
  it('показує імена, клікабельні телефони та адресу', async () => {
    renderPage({ ...dispute, participant_contacts: contacts });

    expect(await screen.findByRole('heading', { name: 'Контакти учасників' })).toBeTruthy();
    expect(screen.getByText('Олена Замовник')).toBeTruthy();
    expect(screen.getByText('Петро Виконавець')).toBeTruthy();
    expect(screen.getByText(ADDRESS)).toBeTruthy();
    expect(telLinks()).toEqual(['tel:+380671234567', 'tel:+380931112233']);
  });

  it('без participant_contacts блоку немає', async () => {
    renderPage(dispute);

    expect(await screen.findByText('Інший товар')).toBeTruthy();
    expect(screen.queryByText('Контакти учасників')).toBeNull();
    expect(telLinks()).toEqual([]);
  });

  it('відсутні значення не стають порожніми посиланнями', async () => {
    renderPage({
      ...dispute,
      participant_contacts: { ...contacts, executor: { full_name: null, phone: null }, exact_address: null },
    });

    expect(await screen.findByText('Дані видалено')).toBeTruthy();
    expect(screen.getByText('Телефон не вказано')).toBeTruthy();
    expect(screen.getByText('Адреса недоступна')).toBeTruthy();
    expect(telLinks()).toEqual(['tel:+380671234567']);
  });

  it('403 на вердикт показується помилкою', async () => {
    renderPage(dispute);

    fireEvent.click(await screen.findByRole('button', { name: /виконавц/i }));
    const confirm = screen.getByRole('dialog').querySelectorAll('button')[1]!;
    fireEvent.click(confirm);

    expect((await screen.findByRole('alert')).textContent).toContain('FORBIDDEN');
  });
});

const verdictButtons = () => screen.queryAllByRole('button', { name: /Виплатити виконавцю|Повернути кошти/ });
const OWN_NOTICE = /не можете розглядати власний спір/;

describe('власний спір модератора', () => {
  it.each(['customer_guid', 'executor_guid'] as const)('%s = поточний користувач: без кнопок вердикту', async (field) => {
    renderPage(dispute, [summary({ [field]: USER })]);

    expect(await screen.findByText(OWN_NOTICE)).toBeTruthy();
    expect(verdictButtons()).toEqual([]);
  });

  it('чужий спір: обидві кнопки, повідомлення немає', async () => {
    renderPage(dispute);

    expect(await screen.findByText('Купити воду')).toBeTruthy();
    expect(verdictButtons()).toHaveLength(2);
    expect(screen.queryByText(OWN_NOTICE)).toBeNull();
  });
});

describe('хронологія подій', () => {
  const at = '2026-12-05T10:00:00.000Z';

  it('показує події по порядку з вердиктом', async () => {
    renderPage({
      ...dispute,
      status_history: [
        { action: 'ORDER_CREATED', created_at: at, metadata: { to: 'PENDING_PAYMENT' } },
        { action: 'ORDER_STATUS_CHANGED', created_at: at, metadata: { from: 'PENDING_CONFIRMATION', to: 'DISPUTED' } },
        {
          action: 'ORDER_STATUS_CHANGED',
          created_at: at,
          metadata: { from: 'DISPUTED', to: 'CANCELLED', resolution: 'REFUND_CUSTOMER' },
        },
      ],
    });

    expect(await screen.findByRole('heading', { name: 'Хронологія подій' })).toBeTruthy();
    const rows = screen.getAllByRole('listitem').map((li) => li.querySelector('div')!.textContent);
    expect(rows).toEqual([
      'Доручення створено',
      'Очікує підтвердження → Спір',
      'Спір → Скасовано · вердикт: Повернути кошти замовнику',
    ]);
  });

  it('без status_history блоку немає', async () => {
    renderPage(dispute);

    expect(await screen.findByText('Інший товар')).toBeTruthy();
    expect(screen.queryByText('Хронологія подій')).toBeNull();
  });
});

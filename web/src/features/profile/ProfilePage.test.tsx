import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionStore } from '../../auth/session-store';
import { clearLocalData, db } from '../../offline/db';
import { apiError, mockFetch, signIn } from '../../test/helpers';
import { ProfilePage } from './ProfilePage';

vi.mock('../../auth/AuthProvider', () => ({
  useAuth: () => ({ profile: { isLoading: false, error: null, data: undefined }, logout: vi.fn(), forget: vi.fn() }),
}));

const EXPORT = {
  exported_at: '2026-12-05T10:00:00.000Z',
  profile: { full_name: 'Олена Коваленко', phone: '+380671234567', home_address: 'вул. Домашня, 7' },
  orders_as_customer: [],
  orders_as_executor: [],
};

const createObjectURL = vi.fn((_blob: Blob) => 'blob:export');
const revokeObjectURL = vi.fn();
const downloads: { href: string; download: string }[] = [];

const exportButton = () => screen.getByRole('button', { name: 'Завантажити мої дані (JSON)' });

function renderPage() {
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <ProfilePage />
    </QueryClientProvider>,
  );
  return queryClient;
}

beforeEach(async () => {
  await clearLocalData();
  signIn();
  downloads.length = 0;
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  // jsdom не має Blob URL і не завантажує файли
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push({ href: this.href, download: this.download });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStore.clear();
});

describe('експорт персональних даних', () => {
  it('зберігає neighbor-helper-export.json із Blob URL і не пише PII на пристрій', async () => {
    const calls = mockFetch(() => ({ body: EXPORT }));
    const queryClient = renderPage();

    fireEvent.click(exportButton());

    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:export'));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/me/export' });
    expect(calls[0]!.headers.Authorization).toBe('Bearer sec_test');
    expect(downloads).toEqual([{ href: 'blob:export', download: 'neighbor-helper-export.json' }]);

    const blob = createObjectURL.mock.calls[0]![0];
    expect(blob.type).toBe('application/json');
    expect(JSON.parse(await blob.text())).toEqual(EXPORT);
    expect(document.querySelector('a[download]')).toBeNull();

    const instance = await db();
    const stored = JSON.stringify([
      await instance.getAll('orders'),
      await instance.getAll('mutations'),
      { ...localStorage },
      { ...sessionStorage },
    ]);
    const cached = JSON.stringify(queryClient.getMutationCache().getAll().map((m) => m.state.data ?? null));
    for (const secret of [EXPORT.profile.full_name, EXPORT.profile.phone, EXPORT.profile.home_address]) {
      expect(stored).not.toContain(secret);
      expect(cached).not.toContain(secret);
    }
  });

  it('429: показує повідомлення з часом повтору, файл не створюється', async () => {
    mockFetch(() => apiError(429, 'RATE_LIMITED', { retry_after: 120 }));
    renderPage();

    fireEvent.click(exportButton());

    expect((await screen.findByRole('alert')).textContent).toContain('через 120 с');
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(downloads).toEqual([]);
  });
});

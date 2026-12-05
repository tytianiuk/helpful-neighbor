import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/types';
import { queryKeys } from '../../lib/query-keys';
import { mockFetch, signIn, USER } from '../../test/helpers';
import { PhoneVerification } from './PhoneVerification';

const PROFILE: Profile = {
  user_guid: USER,
  can_execute: false,
  is_moderator: false,
  full_name: 'Олена',
  phone: null,
  phone_verified: false,
  home_address: null,
};
const BOT_URL = 'https://t.me/my_helper_bot?start=abc';

/** jsdom не відкриває вікон, тому вкладка підмінена. */
const tab = { opener: {} as unknown, close: vi.fn(), location: { replace: vi.fn() } };

function show(mock: boolean, profile: Profile = PROFILE) {
  vi.stubGlobal('open', vi.fn(() => tab));
  signIn();
  mockFetch(() => ({ body: { bot_url: BOT_URL, token: 'abc', expires_in: 300, mock } }));
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  render(
    <QueryClientProvider client={client}>
      <PhoneVerification profile={profile} />
    </QueryClientProvider>,
  );
  return invalidate;
}

const requestLink = () => fireEvent.click(screen.getByRole('button', { name: 'Підтвердити через Telegram' }));
const manualLink = () => screen.queryByRole('link', { name: 'Відкрити вручну' });
const devButton = () => screen.queryByRole('button', { name: 'Імітувати відповідь бота' });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('PhoneVerification', () => {
  it('справжній бот: один клік відкриває Telegram, без імітації', async () => {
    show(false);
    requestLink();
    // Вкладка відкрита синхронно, ще до відповіді сервера
    expect(window.open).toHaveBeenCalledWith('', '_blank');

    await vi.waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith(BOT_URL));
    expect(tab.opener).toBeNull();
    await vi.waitFor(() => expect(manualLink()?.getAttribute('href')).toBe(BOT_URL));
    expect(devButton()).toBeNull();
  });

  it('mock: кнопка імітації замість посилання', async () => {
    show(true);
    expect(devButton()).toBeNull();
    requestLink();

    expect(await screen.findByRole('button', { name: 'Імітувати відповідь бота' })).toBeTruthy();
    expect(manualLink()).toBeNull();
    expect(tab.close).toHaveBeenCalled();
    expect(tab.location.replace).not.toHaveBeenCalled();
  });

  it('повернення у вкладку під час очікування перечитує профіль', async () => {
    const invalidate = show(false);
    requestLink();
    await screen.findByText(/Чекаємо на підтвердження/);
    expect(invalidate).not.toHaveBeenCalled();

    fireEvent(document, new Event('visibilitychange'));

    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.me });
  });

  it('підтверджений номер: бейдж без кнопок', () => {
    show(false, { ...PROFILE, phone: '+380671234567', phone_verified: true });

    expect(screen.getByText(/\+380671234567 підтверджено/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { meApi } from '../../api/endpoints';
import type { Profile } from '../../api/types';
import { ErrorBanner, Notice } from '../../components/ui';
import { DEV_TOOLS } from '../../config';
import { queryKeys } from '../../lib/query-keys';
import { TelegramDevMock } from './TelegramDevMock';

export function PhoneVerification({ profile }: { profile: Profile }) {
  const queryClient = useQueryClient();
  const link = useMutation({ mutationFn: meApi.telegramLink });
  const [waiting, setWaiting] = useState(false);
  const { reset } = link;
  // У mock-режимі справжнього бота немає, тож переходити нікуди
  const botUrl = link.data && !link.data.mock ? link.data.bot_url : null;

  // Основний сигнал — PHONE_VERIFIED по WebSocket; опитування на випадок обриву
  useEffect(() => {
    if (!waiting || profile.phone_verified) return;
    const refresh = () => void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    const timer = setInterval(refresh, 5_000);
    // Повернення з Telegram: таймери у фоновій вкладці сповільнені, тому перевіряємо одразу
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    const expiry = setTimeout(
      () => {
        setWaiting(false);
        reset(); // прострочене посилання більше не пропонуємо
      },
      (link.data?.expires_in ?? 300) * 1000,
    );
    return () => {
      clearInterval(timer);
      clearTimeout(expiry);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [waiting, profile.phone_verified, queryClient, link.data, reset]);

  function openBot() {
    // Вкладка відкривається одразу в обробнику кліку: після await браузер її заблокував би
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    link.mutate(undefined, {
      onSuccess: ({ bot_url, mock }) => {
        setWaiting(true);
        if (mock) tab?.close();
        else tab?.location.replace(bot_url);
      },
      onError: () => tab?.close(),
    });
  }

  return (
    <fieldset className="stack">
      <legend>Підтвердження телефону</legend>
      {profile.phone_verified ? (
        <p className="banner banner-info">✓ Номер {profile.phone} підтверджено</p>
      ) : (
        <>
          <p className="muted">Потрібне, щоб створювати та виконувати доручення. Лише через Telegram-бот.</p>
          <button type="button" className="button" disabled={link.isPending} onClick={openBot}>
            Підтвердити через Telegram
          </button>
          <p className="muted">Відкриється бот: натисніть Start і поділіться номером.</p>
          {botUrl && (
            // Запасний шлях, якщо браузер заблокував вкладку
            <p className="muted">
              Бот не відкрився?{' '}
              <a href={botUrl} target="_blank" rel="noreferrer">
                Відкрити вручну
              </a>
            </p>
          )}
          {link.data?.mock && <p className="muted">Сервер у mock-режимі: справжній бот не підключений.</p>}
          <Notice>{waiting && 'Чекаємо на підтвердження від бота (посилання діє 5 хв)…'}</Notice>
          <ErrorBanner error={link.error} />
          {DEV_TOOLS && link.data?.mock && <TelegramDevMock phone={profile.phone} />}
        </>
      )}
    </fieldset>
  );
}

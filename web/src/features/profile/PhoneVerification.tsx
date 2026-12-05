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

  // Основний сигнал — PHONE_VERIFIED по WebSocket; опитування на випадок обриву
  useEffect(() => {
    if (!waiting || profile.phone_verified) return;
    const timer = setInterval(() => void queryClient.invalidateQueries({ queryKey: queryKeys.me }), 5_000);
    const expiry = setTimeout(() => setWaiting(false), (link.data?.expires_in ?? 300) * 1000);
    return () => {
      clearInterval(timer);
      clearTimeout(expiry);
    };
  }, [waiting, profile.phone_verified, queryClient, link.data]);

  return (
    <fieldset className="stack">
      <legend>Підтвердження телефону</legend>
      {profile.phone_verified ? (
        <p className="banner banner-info">✓ Номер {profile.phone} підтверджено</p>
      ) : (
        <>
          <p className="muted">Потрібне, щоб виконувати доручення. Лише через Telegram-бот.</p>
          <button
            type="button"
            className="button"
            disabled={link.isPending}
            onClick={() => link.mutate(undefined, { onSuccess: () => setWaiting(true) })}
          >
            Підтвердити через Telegram
          </button>
          {link.data && (
            <a className="button button-secondary" href={link.data.bot_url} target="_blank" rel="noreferrer">
              Відкрити бота
            </a>
          )}
          <Notice>{waiting && 'Чекаємо на підтвердження від бота (посилання діє 5 хв)…'}</Notice>
          <ErrorBanner error={link.error} />
          {DEV_TOOLS && <TelegramDevMock phone={profile.phone} />}
        </>
      )}
    </fieldset>
  );
}

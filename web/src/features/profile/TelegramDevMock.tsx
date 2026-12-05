import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { meApi } from '../../api/endpoints';
import { ApiError } from '../../api/errors';
import { ErrorBanner } from '../../components/ui';
import { queryKeys } from '../../lib/query-keys';

/** Лише dev: два оновлення, які в mock-режимі надіслав би бот (ADR_009). */
async function simulateBot(phone: string): Promise<string> {
  const { token } = await meApi.telegramLink();
  const id = Math.floor(Math.random() * 1_000_000_000) + 1;
  const base = { chat: { id, type: 'private' }, from: { id } };

  const start = await meApi.mockTelegramUpdate({ ...base, text: `/start ${token}` });
  if (start.result !== 'CONTACT_REQUESTED') return start.result ?? 'Сервер не в mock-режимі';

  const contact = await meApi.mockTelegramUpdate({ ...base, contact: { phone_number: phone, user_id: id } });
  return contact.result ?? 'Сервер не в mock-режимі';
}

export function TelegramDevMock({ phone }: { phone: string | null }) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState(phone ?? '+380');
  const simulate = useMutation({
    mutationFn: simulateBot,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.me }),
  });
  const secretRequired = simulate.error instanceof ApiError && simulate.error.status === 401;

  return (
    <div className="dev stack">
      <strong>DEV: імітація бота</strong>
      <label>
        Номер із «контакту»
        <input type="tel" value={value} onChange={(e) => setValue(e.target.value)} />
      </label>
      <button type="button" className="button button-secondary" disabled={simulate.isPending} onClick={() => simulate.mutate(value)}>
        Імітувати відповідь бота
      </button>
      {simulate.data && <p role="status">Результат: {simulate.data}</p>}
      <ErrorBanner
        error={secretRequired ? 'Вебхук вимагає секрет: приберіть TELEGRAM_WEBHOOK_SECRET у локальному .env' : simulate.error}
      />
    </div>
  );
}

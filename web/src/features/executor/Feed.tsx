import { useQuery, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ordersApi } from '../../api/endpoints';
import { ApiError } from '../../api/errors';
import type { NearbyOrder } from '../../api/types';
import { ErrorBanner, Notice, useNow } from '../../components/ui';
import type { Point } from '../../geo/presets';
import { formatDistance, formatRemaining } from '../../lib/format';
import { CATEGORY_LABELS } from '../../lib/labels';
import { formatMoney } from '../../lib/money';
import { queryKeys } from '../../lib/query-keys';
import { mutationQueue } from '../../offline/queue';
import { useQueue } from '../../offline/useQueue';
import { removeFromFeed } from '../../realtime/apply-event';

// Скасування і тайм-аут пошуку не мають подій (ADR_011), тому стрічка перечитується
const REFRESH_MS = 30_000;

export function Feed({ position }: { position: Point }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const queue = useQueue();
  const now = useNow();
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // ~100 м: тремтіння GPS не повинно перезапитувати стрічку
  const lat = Number(position.lat.toFixed(3));
  const lng = Number(position.lng.toFixed(3));

  const feed = useQuery({
    queryKey: [...queryKeys.feed, lat, lng],
    queryFn: () => ordersApi.nearby(lat, lng),
    refetchInterval: REFRESH_MS,
    placeholderData: keepPreviousData,
  });

  const items = (feed.data?.items ?? []).filter(
    (item) => !item.search_expires_at || Date.parse(item.search_expires_at) > now,
  );

  async function accept(order: NearbyOrder) {
    setBusyId(order.id);
    setError(null);
    try {
      const result = await mutationQueue.submit({ orderId: order.id, action: 'accept' });
      if (result.status === 'sent') navigate(`/executor/orders/${order.id}`);
    } catch (err) {
      setError(err);
      if (err instanceof ApiError && err.status === 409) removeFromFeed(queryClient, order.id);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="stack" aria-label="Доручення поблизу">
      <div className="row between">
        <h2>Поруч (до 2 км)</h2>
        <button type="button" className="chip" onClick={() => void feed.refetch()}>
          Оновити
        </button>
      </div>
      <ErrorBanner error={error ?? feed.error} />
      {feed.isLoading && <p>Шукаємо…</p>}
      {!feed.isLoading && items.length === 0 && <p className="muted">Поки немає доручень поблизу.</p>}
      <ul className="stack" aria-live="polite">
        {items.map((item) => {
          const queued = queue.some((q) => q.orderId === item.id && q.action === 'accept' && q.state !== 'failed');
          return (
            <li key={item.id} className="card">
              <div className="row between">
                <strong>{CATEGORY_LABELS[item.category]}</strong>
                <span className="muted">{formatDistance(item.distance_meters)}</span>
              </div>
              <p>{item.description ?? 'Завантажуємо опис…'}</p>
              <div className="row between">
                <span className="price">{formatMoney(item.reward_amount)}</span>
                {item.search_expires_at && (
                  <span className="muted">ще {formatRemaining(Date.parse(item.search_expires_at) - now)}</span>
                )}
              </div>
              {queued ? (
                <Notice>Прийняття очікує відправки. Доручення ще не закріплене за вами.</Notice>
              ) : (
                <button type="button" className="button" disabled={busyId !== null} onClick={() => void accept(item)}>
                  Прийняти
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

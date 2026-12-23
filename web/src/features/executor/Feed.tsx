import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError } from '../../api/errors';
import type { NearbyOrder } from '../../api/types';
import { ErrorBanner, Notice } from '../../components/ui';
import type { Point } from '../../geo/presets';
import { formatDistance, formatRemaining } from '../../lib/format';
import { CATEGORY_LABELS } from '../../lib/labels';
import { formatMoney } from '../../lib/money';
import { mutationQueue } from '../../offline/queue';
import { useQueue } from '../../offline/useQueue';
import { removeFromFeed } from '../../realtime/apply-event';
import { useNearbyFeed } from './useNearbyFeed';

/** selected — новий об'єкт на кожен клік по маркеру, щоб повторний клік знову прокрутив до картки. */
export function Feed({ position, selected }: { position: Point; selected?: { id: string } | null }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const queue = useQueue();
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const { feed, items, now } = useNearbyFeed(position);
  const cards = useRef(new Map<string, HTMLLIElement>());

  useEffect(() => {
    const card = selected && cards.current.get(selected.id);
    if (!card) return;
    card.focus({ preventScroll: true });
    card.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [selected]);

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
            <li
              key={item.id}
              ref={(node) => {
                if (node) cards.current.set(item.id, node);
                else cards.current.delete(item.id);
              }}
              tabIndex={-1}
              aria-current={selected?.id === item.id || undefined}
              className={selected?.id === item.id ? 'card card-selected' : 'card'}
            >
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

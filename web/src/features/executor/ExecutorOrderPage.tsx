import { lazy } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { OrderStatus } from '../../api/types';
import { MapSlot } from '../../components/map/MapSlot';
import { Countdown, ErrorBanner, Notice } from '../../components/ui';
import { DisputeCard } from '../orders/DisputeCard';
import { useOrder, useOrderActions } from '../orders/hooks';
import { OrderSummary } from '../orders/OrderList';
import { ExecutorActions } from './ExecutorActions';

const ExecutorOrderMap = lazy(() => import('./ExecutorOrderMap').then((m) => ({ default: m.ExecutorOrderMap })));

// Ті самі стани, у яких виконавець бачить адресу
const MAP_STATUSES: OrderStatus[] = ['ACCEPTED', 'IN_PROGRESS', 'PENDING_CONFIRMATION'];

export function ExecutorOrderPage() {
  const { id = '' } = useParams();
  const { order, stale, isLoading, error } = useOrder(id);
  const actions = useOrderActions(id);
  const details = order?.private_details;

  return (
    <section className="stack">
      <Link to="/executor">← Стрічка</Link>
      {isLoading && <p>Завантаження…</p>}
      <ErrorBanner error={error} />
      {actions.queued.includes('accept') && !order && <Notice>{actions.notice}</Notice>}
      {order && (
        <>
          <OrderSummary order={order} />
          {stale && <Notice>Немає зв'язку: показано збережений стан. Адреса й телефон не зберігаються на пристрої.</Notice>}
          {details && (
            <dl className="card">
              <dt>Адреса</dt>
              <dd>{details.exact_address ?? '—'}</dd>
              <dt>Телефон замовника</dt>
              <dd>
                {details.customer_phone ? <a href={`tel:${details.customer_phone}`}>{details.customer_phone}</a> : 'не вказано'}
              </dd>
            </dl>
          )}
          {MAP_STATUSES.includes(order.status) && (
            <MapSlot>
              <ExecutorOrderMap order={order} />
            </MapSlot>
          )}
          {order.status === 'PENDING_CONFIRMATION' && order.confirm_deadline_at && (
            <Countdown until={order.confirm_deadline_at} label="Замовник має відповісти за" />
          )}
          {order.photo_url && <img className="photo" src={order.photo_url} alt="Ваш фотозвіт" />}
          {order.dispute_id && <DisputeCard disputeId={order.dispute_id} />}
          <Notice>{actions.notice}</Notice>
          <ErrorBanner error={actions.error} />
          <ExecutorActions
            order={order}
            queued={actions.queued}
            busy={actions.busy}
            onRun={(action, photo) => void actions.run(action, { photo })}
          />
        </>
      )}
    </section>
  );
}

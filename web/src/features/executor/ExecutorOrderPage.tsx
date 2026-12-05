import { Link, useParams } from 'react-router-dom';
import type { OrderStatus } from '../../api/types';
import { Countdown, ErrorBanner, Notice } from '../../components/ui';
import { useOrder, useOrderActions } from '../orders/hooks';
import { OrderSummary } from '../orders/OrderList';
import { ExecutorActions } from './ExecutorActions';
import { ExecutorOrderMap } from './ExecutorOrderMap';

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
          {MAP_STATUSES.includes(order.status) && <ExecutorOrderMap order={order} />}
          {order.status === 'PENDING_CONFIRMATION' && order.confirm_deadline_at && (
            <Countdown until={order.confirm_deadline_at} label="Замовник має відповісти за" />
          )}
          {order.photo_url && <img className="photo" src={order.photo_url} alt="Ваш фотозвіт" />}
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

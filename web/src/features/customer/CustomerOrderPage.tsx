import { Link, useParams } from 'react-router-dom';
import { Countdown, ErrorBanner, Notice } from '../../components/ui';
import { DisputeCard } from '../orders/DisputeCard';
import { useOrder, useOrderActions } from '../orders/hooks';
import { OrderSummary } from '../orders/OrderList';
import { CustomerActions } from './CustomerActions';
import { PaymentPanel } from './PaymentPanel';

export function CustomerOrderPage() {
  const { id = '' } = useParams();
  const { order, stale, isLoading, error } = useOrder(id);
  const actions = useOrderActions(id);

  return (
    <section className="stack">
      <Link to="/customer">← Мої замовлення</Link>
      {isLoading && <p>Завантаження…</p>}
      <ErrorBanner error={error} />
      {order && (
        <>
          <OrderSummary order={order} />
          {stale && <Notice>Немає зв'язку: показано збережений стан.</Notice>}
          {order.status === 'PENDING_PAYMENT' && <PaymentPanel order={order} />}
          {order.status === 'PENDING_CONFIRMATION' && order.confirm_deadline_at && (
            <Countdown until={order.confirm_deadline_at} label="Автопідтвердження через" />
          )}
          {order.photo_url && (
            <figure>
              <img className="photo" src={order.photo_url} alt="Фотозвіт виконавця" />
              <figcaption className="muted">Фотозвіт виконавця</figcaption>
            </figure>
          )}
          {order.dispute_id && <DisputeCard disputeId={order.dispute_id} />}
          <Notice>{actions.notice}</Notice>
          <ErrorBanner error={actions.error} />
          <CustomerActions
            order={order}
            queued={actions.queued}
            busy={actions.busy}
            onRun={(action, reason) => void actions.run(action, { reason })}
          />
        </>
      )}
    </section>
  );
}

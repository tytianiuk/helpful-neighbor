import { Link } from 'react-router-dom';
import type { Order } from '../../api/types';
import { StatusBadge } from '../../components/ui';
import { CATEGORY_LABELS } from '../../lib/labels';
import { formatMoney } from '../../lib/money';

export function OrderList({ items, basePath }: { items: Order[]; basePath: string }) {
  return (
    <ul className="stack">
      {items.map((order) => (
        <li key={order.id}>
          <Link to={`${basePath}/${order.id}`} className="card card-link">
            <span className="row between">
              <strong>{CATEGORY_LABELS[order.category]}</strong>
              <StatusBadge status={order.status} />
            </span>
            <span className="clamp">{order.description}</span>
            <span className="price">{formatMoney(order.reward_amount)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function OrderSummary({ order }: { order: Order }) {
  return (
    <>
      <div className="row between">
        <h1>{CATEGORY_LABELS[order.category]}</h1>
        <StatusBadge status={order.status} />
      </div>
      <p>{order.description}</p>
      <p className="price">{formatMoney(order.reward_amount)}</p>
    </>
  );
}

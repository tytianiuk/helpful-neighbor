import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ErrorBanner } from '../../components/ui';
import { useOrderList } from '../orders/hooks';
import { OrderList } from '../orders/OrderList';

export function MyOrdersPage() {
  const [tab, setTab] = useState<'active' | 'history'>('active');
  const { items, isLoading, error } = useOrderList('customer', tab);

  return (
    <section className="stack">
      <h1>Мої замовлення</h1>
      <Link to="/customer/new" className="button">
        + Нове доручення
      </Link>
      <div className="row" role="group" aria-label="Фільтр замовлень">
        {(['active', 'history'] as const).map((value) => (
          <button key={value} type="button" className="chip" aria-pressed={tab === value} onClick={() => setTab(value)}>
            {value === 'active' ? 'Активні' : 'Історія'}
          </button>
        ))}
      </div>
      {isLoading && <p>Завантаження…</p>}
      <ErrorBanner error={error} />
      {!isLoading && !error && items.length === 0 && <p className="muted">Тут поки порожньо.</p>}
      <OrderList items={items} basePath="/customer/orders" />
    </section>
  );
}

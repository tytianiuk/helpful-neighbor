import { lazy, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../auth/AuthProvider';
import { MapSlot } from '../../components/map/MapSlot';
import { ErrorBanner } from '../../components/ui';
import { useOrderList } from '../orders/hooks';
import { OrderList } from '../orders/OrderList';
import { Feed } from './Feed';
import { usePresence } from './PresenceProvider';

const ExecutorMap = lazy(() => import('./ExecutorMap').then((m) => ({ default: m.ExecutorMap })));

export function ExecutorPage() {
  const { user } = useAuth();
  const presence = usePresence();
  const [showHistory, setShowHistory] = useState(false);
  const [selected, setSelected] = useState<{ id: string } | null>(null);
  const active = useOrderList('executor', 'active');
  const history = useOrderList('executor', 'history');

  return (
    <section className="stack">
      <h1>Виконавець</h1>

      {!user?.can_execute ? (
        <div className="card">
          <p>Щоб виходити на лінію, підтвердіть номер телефону через Telegram.</p>
          <Link to="/profile" className="button">
            Підтвердити телефон
          </Link>
        </div>
      ) : (
        <>
          <button
            type="button"
            className={presence.online ? 'switch switch-on' : 'switch'}
            role="switch"
            aria-checked={presence.online}
            disabled={presence.busy && !presence.online}
            onClick={() => void (presence.online ? presence.goOffline() : presence.goOnline())}
          >
            <span>{presence.online ? 'На лінії' : 'Офлайн'}</span>
            <span aria-hidden="true">{presence.online ? '●' : '○'}</span>
          </button>
          <ErrorBanner error={presence.error} />
          <button
            type="button"
            className="button button-secondary"
            aria-pressed={presence.tracking}
            disabled={presence.busy}
            onClick={() => void presence.locate()}
          >
            {presence.tracking ? '✓ Відстежую мою геолокацію' : 'Використати мою геолокацію'}
          </button>
          {presence.online && <p className="muted">Тримайте застосунок відкритим: у фоні координати не передаються.</p>}
        </>
      )}

      {active.items.length > 0 && (
        <>
          <h2>Мої активні</h2>
          <OrderList items={active.items} basePath="/executor/orders" />
        </>
      )}
      <ErrorBanner error={active.error} />

      {user?.can_execute && presence.position && (
        <MapSlot>
          <ExecutorMap
            position={presence.position}
            online={presence.online}
            selectedId={selected?.id}
            onSelect={(id) => setSelected({ id })}
          />
        </MapSlot>
      )}
      {user?.can_execute && presence.online && presence.position && (
        <Feed position={presence.position} selected={selected} />
      )}

      <button type="button" className="chip" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>
        Історія виконаних
      </button>
      {showHistory && <OrderList items={history.items} basePath="/executor/orders" />}
    </section>
  );
}

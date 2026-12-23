import { useEffect, useState, useSyncExternalStore } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { mutationQueue } from '../offline/queue';
import { ACTION_LABELS, useQueue } from '../offline/useQueue';
import { useRealtime } from '../realtime/RealtimeProvider';

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

function NetworkIndicator() {
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine);
  const { status } = useRealtime();
  const [state, label] = !online
    ? ['off', 'Офлайн']
    : status === 'open'
      ? ['on', 'Онлайн']
      : ['wait', "З'єднання…"];
  return (
    <span className={`network network-${state}`} role="status">
      <span aria-hidden="true">●</span> {label}
    </span>
  );
}

function QueueButton() {
  const queue = useQueue();
  const [open, setOpen] = useState(false);
  const failed = queue.filter((item) => item.state === 'failed').length;

  useEffect(() => {
    if (queue.length === 0) setOpen(false);
  }, [queue.length]);

  return (
    <>
      <span aria-live="polite">
        {queue.length > 0 && (
          <button
            type="button"
            className={failed ? 'chip chip-error' : 'chip'}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {failed ? `Помилки: ${failed}` : `У черзі: ${queue.length}`}
          </button>
        )}
      </span>
      {open && (
        <section className="queue-panel card" aria-label="Черга відправки">
          <ul className="stack">
            {queue.map((item) => (
              <li key={item.seq}>
                <strong>{ACTION_LABELS[item.action]}</strong> · №{item.orderId.slice(0, 8)}
                <div className={item.state === 'failed' ? 'text-error' : 'muted'}>
                  {item.state === 'failed'
                    ? item.error?.message
                    : item.state === 'sending'
                      ? 'Відправляється…'
                      : 'Очікує відправки'}
                </div>
                {item.state === 'failed' && (
                  <div className="row">
                    <button type="button" className="button button-secondary" onClick={() => void mutationQueue.retry(item.seq)}>
                      Повторити
                    </button>
                    <button type="button" className="button button-secondary" onClick={() => void mutationQueue.dismiss(item.seq)}>
                      Прибрати
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          <button type="button" className="button" onClick={() => void mutationQueue.flush()}>
            Відправити зараз
          </button>
        </section>
      )}
    </>
  );
}

export function Layout() {
  const { user } = useAuth();
  return (
    <div className="app">
      <header className="header">
        <span className="brand">Сусід-помічник</span>
        <div className="header-status">
          <NetworkIndicator />
          <QueueButton />
        </div>
      </header>
      <main className="content">
        <Outlet />
      </main>
      <nav className="bottom-nav" aria-label="Розділи">
        <NavLink to="/customer">Замовник</NavLink>
        <NavLink to="/executor">Виконавець</NavLink>
        {user?.is_moderator && <NavLink to="/moderator">Модератор</NavLink>}
        <NavLink to="/profile">Профіль</NavLink>
      </nav>
    </div>
  );
}

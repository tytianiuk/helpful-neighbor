import { useEffect, useRef, useState, type ReactNode } from 'react';
import { errorMessage } from '../api/errors';
import type { OrderStatus } from '../api/types';
import { formatRemaining } from '../lib/format';
import { STATUS_LABELS } from '../lib/labels';

export function ErrorBanner({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p className="banner banner-error" role="alert">
      {typeof error === 'string' ? error : errorMessage(error)}
    </p>
  );
}

export function Notice({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p className="banner banner-info" role="status">
      {children}
    </p>
  );
}

export function StatusBadge({ status }: { status: OrderStatus }) {
  return <span className={`badge badge-${status.toLowerCase()}`}>{STATUS_LABELS[status]}</span>;
}

export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function Countdown({ until, label }: { until: string; label: string }) {
  const remaining = Date.parse(until) - useNow();
  return (
    <p className="muted">
      {label}: <strong>{remaining > 0 ? formatRemaining(remaining) : 'час вийшов'}</strong>
    </p>
  );
}

export function ConfirmDialog(props: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  disabled?: boolean;
  onConfirm(): void;
  onCancel(): void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => cancel.current?.focus(), []);
  return (
    <div className="overlay" onKeyDown={(event) => event.key === 'Escape' && props.onCancel()}>
      <div className="card dialog" role="dialog" aria-modal="true" aria-label={props.title}>
        <h2>{props.title}</h2>
        <div>{props.children}</div>
        <div className="row">
          <button ref={cancel} type="button" className="button button-secondary" onClick={props.onCancel}>
            Назад
          </button>
          <button
            type="button"
            className={props.danger ? 'button button-danger' : 'button'}
            disabled={props.disabled}
            onClick={props.onConfirm}
          >
            {props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

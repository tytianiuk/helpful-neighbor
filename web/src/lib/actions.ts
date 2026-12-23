import type { OrderStatus } from '../api/types';

export type CustomerAction = 'confirm' | 'dispute' | 'cancel';
export type ExecutorAction = 'start' | 'refuse' | 'complete';

/** Дії замовника за матрицею order-fsm.md. Спір — лише поки вікно підтвердження відкрите. */
export function customerActions(status: OrderStatus, confirmDeadlineAt: string | null, now = Date.now()): CustomerAction[] {
  if (status === 'SEARCHING') return ['cancel'];
  if (status !== 'PENDING_CONFIRMATION') return [];
  const open = !confirmDeadlineAt || Date.parse(confirmDeadlineAt) > now;
  return open ? ['confirm', 'dispute'] : ['confirm'];
}

/**
 * Дії виконавця. startQueued — «Старт» ще чекає в черзі: фото вже можна додати,
 * черга відправить start перед complete.
 */
export function executorActions(status: OrderStatus, startQueued = false): ExecutorAction[] {
  if (status === 'ACCEPTED') return startQueued ? ['complete'] : ['start', 'refuse'];
  return status === 'IN_PROGRESS' ? ['complete'] : [];
}

export const isTerminal = (status: OrderStatus): boolean => status === 'COMPLETED' || status === 'CANCELLED';

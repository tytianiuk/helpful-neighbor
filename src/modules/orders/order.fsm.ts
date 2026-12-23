import { AppError } from '../../shared/errors/app-error.js';

export const ORDER_STATUSES = [
  'PENDING_PAYMENT',
  'SEARCHING',
  'ACCEPTED',
  'IN_PROGRESS',
  'PENDING_CONFIRMATION',
  'COMPLETED',
  'CANCELLED',
  'DISPUTED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Матриця переходів зі spec/precesses/order-fsm.md. */
export const ORDER_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PENDING_PAYMENT: ['SEARCHING', 'CANCELLED'],
  SEARCHING: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['IN_PROGRESS', 'CANCELLED'],
  IN_PROGRESS: ['PENDING_CONFIRMATION'],
  PENDING_CONFIRMATION: ['COMPLETED', 'DISPUTED'],
  DISPUTED: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

/** Стани, в яких призначений виконавець бачить адресу й телефон замовника. */
export const PRIVATE_ACCESS_STATUSES: readonly OrderStatus[] = ['ACCEPTED', 'IN_PROGRESS', 'PENDING_CONFIRMATION'];

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

export function isTerminal(status: OrderStatus): boolean {
  return ORDER_TRANSITIONS[status].length === 0;
}

export function invalidTransition(from: OrderStatus, to: OrderStatus): AppError {
  return new AppError('INVALID_STATE_TRANSITION', 'Недозволений перехід стану замовлення', { from, to });
}

export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) {
    throw invalidTransition(from, to);
  }
}

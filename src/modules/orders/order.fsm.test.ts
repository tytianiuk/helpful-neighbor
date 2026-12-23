import { describe, expect, it } from 'vitest';
import {
  assertTransition,
  canTransition,
  isTerminal,
  ORDER_STATUSES,
  PRIVATE_ACCESS_STATUSES,
  type OrderStatus,
} from './order.fsm.js';

// Незалежна копія матриці зі spec/precesses/order-fsm.md
const ALLOWED: Array<[OrderStatus, OrderStatus]> = [
  ['PENDING_PAYMENT', 'SEARCHING'],
  ['PENDING_PAYMENT', 'CANCELLED'],
  ['SEARCHING', 'ACCEPTED'],
  ['SEARCHING', 'CANCELLED'],
  ['ACCEPTED', 'IN_PROGRESS'],
  ['ACCEPTED', 'CANCELLED'],
  ['IN_PROGRESS', 'PENDING_CONFIRMATION'],
  ['PENDING_CONFIRMATION', 'COMPLETED'],
  ['PENDING_CONFIRMATION', 'DISPUTED'],
  ['DISPUTED', 'COMPLETED'],
  ['DISPUTED', 'CANCELLED'],
];

const ALL_PAIRS = ORDER_STATUSES.flatMap((from) => ORDER_STATUSES.map((to) => [from, to] as [OrderStatus, OrderStatus]));
const isAllowed = ([from, to]: [OrderStatus, OrderStatus]) => ALLOWED.some(([f, t]) => f === from && t === to);

describe('Order FSM', () => {
  it.each(ALLOWED)('дозволяє %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
    expect(() => assertTransition(from, to)).not.toThrow();
  });

  it.each(ALL_PAIRS.filter((pair) => !isAllowed(pair)))('забороняє %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(false);
    expect(() => assertTransition(from, to)).toThrowError(
      expect.objectContaining({ code: 'INVALID_STATE_TRANSITION', statusCode: 409 }),
    );
  });

  it('термінальні лише COMPLETED і CANCELLED', () => {
    expect(ORDER_STATUSES.filter(isTerminal)).toEqual(['COMPLETED', 'CANCELLED']);
  });

  it('PII доступні лише в ACCEPTED, IN_PROGRESS, PENDING_CONFIRMATION', () => {
    expect(PRIVATE_ACCESS_STATUSES).toEqual(['ACCEPTED', 'IN_PROGRESS', 'PENDING_CONFIRMATION']);
  });
});

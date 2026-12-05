import { ordersRepository, type OrdersRepository } from '../modules/orders/orders.repository.js';
import { ordersService, type OrdersService } from '../modules/orders/orders.service.js';
import { PeriodicWorker, processDue } from './periodic-worker.js';

const INTERVAL_MS = 15_000;
const BATCH_SIZE = 100;

/**
 * SEARCHING із простроченим search_expires_at → CANCELLED + REFUND;
 * неоплачені PENDING_PAYMENT → CANCELLED (або SEARCHING, якщо вебхук загубився).
 */
export function createSearchTimeoutWorker(
  orders: OrdersRepository = ordersRepository,
  service: OrdersService = ordersService,
): PeriodicWorker {
  const name = 'SearchTimeoutWorker';
  return new PeriodicWorker(name, INTERVAL_MS, async (shouldStop) => {
    const searches = await processDue(
      name,
      await orders.findExpiredSearchIds(BATCH_SIZE),
      (id) => service.expireSearch(id),
      shouldStop,
    );
    const payments = await processDue(
      name,
      await orders.findStalePaymentIds(BATCH_SIZE),
      (id) => service.expirePayment(id),
      shouldStop,
    );
    return searches + payments;
  });
}

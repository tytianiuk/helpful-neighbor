import { ordersRepository, type OrdersRepository } from '../modules/orders/orders.repository.js';
import { ordersService, type OrdersService } from '../modules/orders/orders.service.js';
import { PeriodicWorker, processDue } from './periodic-worker.js';

const INTERVAL_MS = 30_000;
const BATCH_SIZE = 100;

/** PENDING_CONFIRMATION із простроченим confirm_deadline_at → COMPLETED + CAPTURE → PAYOUT. */
export function createAutoConfirmWorker(
  orders: OrdersRepository = ordersRepository,
  service: OrdersService = ordersService,
): PeriodicWorker {
  const name = 'AutoConfirmWorker';
  return new PeriodicWorker(name, INTERVAL_MS, async (shouldStop) =>
    processDue(name, await orders.findExpiredConfirmationIds(BATCH_SIZE), (id) => service.autoConfirm(id), shouldStop),
  );
}

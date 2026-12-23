import { presenceRepository, type PresenceRepository } from '../modules/orders/presence.repository.js';
import { PeriodicWorker } from './periodic-worker.js';

const INTERVAL_MS = 10_000;

/** Виконавці без executor:online:{user_guid} (TTL 30 с) прибираються з geo:executors. */
export function createStaleExecutorWorker(presence: PresenceRepository = presenceRepository): PeriodicWorker {
  return new PeriodicWorker('StaleExecutorWorker', INTERVAL_MS, (shouldStop) => presence.removeStale(shouldStop));
}

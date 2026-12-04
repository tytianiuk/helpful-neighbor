import { createAutoConfirmWorker } from './auto-confirm.worker.js';
import { PaymentRetryWorker } from './payment-retry.worker.js';
import { createSearchTimeoutWorker } from './search-timeout.worker.js';

/** Воркери запускає лише server.ts, тому buildApp() у тестах не створює таймерів. */
export function createWorkers() {
  const workers = [createSearchTimeoutWorker(), createAutoConfirmWorker(), new PaymentRetryWorker()];
  return {
    start: () => workers.forEach((worker) => worker.start()),
    stop: async () => {
      await Promise.all(workers.map((worker) => worker.stop()));
    },
  };
}

import { env, type Env } from '../config/env.js';
import { createAutoConfirmWorker } from './auto-confirm.worker.js';
import { PaymentRetryWorker } from './payment-retry.worker.js';
import { createSearchTimeoutWorker } from './search-timeout.worker.js';
import { createStaleExecutorWorker } from './stale-executor.worker.js';
import { TelegramPollingWorker } from './telegram-polling.worker.js';

/** Воркери запускає лише server.ts, тому buildApp() у тестах не створює таймерів. */
export function createWorkers(config: Pick<Env, 'TELEGRAM_BOT_MODE' | 'NODE_ENV'> = env) {
  const workers = [
    createSearchTimeoutWorker(),
    createAutoConfirmWorker(),
    new PaymentRetryWorker(),
    createStaleExecutorWorker(),
    ...(config.TELEGRAM_BOT_MODE === 'polling' && config.NODE_ENV !== 'test' ? [new TelegramPollingWorker()] : []),
  ];
  return {
    start: () => workers.forEach((worker) => worker.start()),
    stop: async () => {
      await Promise.all(workers.map((worker) => worker.stop()));
    },
  };
}

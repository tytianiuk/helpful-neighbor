import { setTimeout as sleep } from 'node:timers/promises';
import type { Redis } from 'ioredis';
import { paymentRetryQueue, type PaymentRetryQueue } from '../modules/payments/payment-retry.queue.js';
import { paymentSagaService, type PaymentSagaService } from '../modules/payments/payment-saga.service.js';
import { createRedisConnection } from '../shared/redis/client.js';

/** Скінченний тайм-аут BRPOP: зупинка сервера чекає не довше за нього. */
const BLOCK_SECONDS = 1;
/** Пауза, коли в черзі лишилися тільки відкладені задачі або Redis недоступний. */
const IDLE_MS = 500;

export type RetryPass = 'empty' | 'deferred' | 'processed';

/** Споживач queue:payment_retries (payment-saga.md §4). */
export class PaymentRetryWorker {
  private loop: Promise<void> | undefined;
  private abort = new AbortController();
  private connection: Redis | undefined;

  constructor(
    private readonly queue: PaymentRetryQueue = paymentRetryQueue,
    private readonly saga: Pick<PaymentSagaService, 'retry'> = paymentSagaService,
    private readonly now: () => number = Date.now,
    private readonly idleMs: number = IDLE_MS,
  ) {}

  start(): void {
    if (this.loop) return;
    this.abort = new AbortController();
    this.connection = createRedisConnection('nh-payment-retry');
    this.loop = this.run(this.abort.signal);
  }

  /** Дочікується поточної задачі та закриває власне з'єднання. */
  async stop(): Promise<void> {
    if (!this.loop) return;
    this.abort.abort();
    await this.loop;
    this.loop = undefined;
    await this.connection?.quit().catch(() => this.connection?.disconnect());
    this.connection = undefined;
  }

  /** Одна задача з черги (також для тестів). */
  async processNext(): Promise<RetryPass> {
    const task = await this.queue.take(BLOCK_SECONDS, this.connection);
    if (!task) return 'empty';
    if (task.not_before > this.now()) {
      await this.queue.requeue(task);
      return 'deferred';
    }
    try {
      await this.saga.retry(task.saga_step_id, task.attempt);
    } catch (err) {
      // Збій БД чи Redis, а не шлюзу: задачу не губимо й спробу не витрачаємо.
      console.error(`PaymentRetryWorker: крок ${task.saga_step_id} не оброблено:`, err);
      await this.queue.requeue({ ...task, not_before: this.now() + 5_000 });
    }
    return 'processed';
  }

  private async run(signal: AbortSignal): Promise<void> {
    let deferred = 0;
    while (!signal.aborted) {
      try {
        const pass = await this.processNext();
        deferred = pass === 'deferred' ? deferred + 1 : 0;
        // Усю чергу переглянуто й нічого не дозріло — не крутимо цикл вхолосту.
        if (pass === 'deferred' && deferred >= (await this.queue.size())) {
          deferred = 0;
          await this.pause(signal);
        }
      } catch (err) {
        console.error('PaymentRetryWorker: черга недоступна:', err);
        await this.pause(signal);
      }
    }
  }

  private async pause(signal: AbortSignal): Promise<void> {
    await sleep(this.idleMs, undefined, { signal }).catch(() => undefined);
  }
}

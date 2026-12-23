import type { Redis } from 'ioredis';
import { redis } from '../../shared/redis/client.js';

export const PAYMENT_RETRY_QUEUE = 'queue:payment_retries';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/**
 * Затримки з payment-saga.md §4, сумарно ~22 год 43 хв (nfr.md §2: повтори до 24 годин).
 * Їхня кількість — це ліміт повторів.
 */
export const RETRY_DELAYS_MS: readonly number[] = [
  5 * SECOND,
  30 * SECOND,
  2 * MINUTE,
  10 * MINUTE,
  30 * MINUTE,
  HOUR,
  3 * HOUR,
  6 * HOUR,
  12 * HOUR,
];

export interface PaymentRetryTask {
  saga_step_id: string;
  /** Номер наступного повтору, від 1. */
  attempt: number;
  /** Unix-час у мс, раніше якого повтор не виконується. */
  not_before: number;
}

export class PaymentRetryQueue {
  constructor(
    private readonly now: () => number = Date.now,
    private readonly delaysMs: readonly number[] = RETRY_DELAYS_MS,
  ) {}

  get maxAttempts(): number {
    return this.delaysMs.length;
  }

  async push(sagaStepId: string, attempt = 1): Promise<void> {
    const delay = this.delaysMs[Math.min(attempt, this.maxAttempts) - 1]!;
    await this.requeue({ saga_step_id: sagaStepId, attempt, not_before: this.now() + delay });
  }

  /** Повертає задачу в чергу без зміни лічильника спроб. */
  async requeue(task: PaymentRetryTask): Promise<void> {
    await redis.lpush(PAYMENT_RETRY_QUEUE, JSON.stringify(task));
  }

  /** BRPOP із тайм-аутом. Блокуючому виклику потрібне власне з'єднання. */
  async take(timeoutSeconds: number, connection: Redis = redis): Promise<PaymentRetryTask | null> {
    const reply = await connection.brpop(PAYMENT_RETRY_QUEUE, timeoutSeconds);
    if (!reply) return null;
    try {
      const task = JSON.parse(reply[1]) as Partial<PaymentRetryTask>;
      if (typeof task.saga_step_id !== 'string') throw new Error('немає saga_step_id');
      return { saga_step_id: task.saga_step_id, attempt: task.attempt ?? 1, not_before: task.not_before ?? 0 };
    } catch (err) {
      console.error(`${PAYMENT_RETRY_QUEUE}: пошкоджену задачу відкинуто:`, err);
      return null;
    }
  }

  size(): Promise<number> {
    return redis.llen(PAYMENT_RETRY_QUEUE);
  }
}

export const paymentRetryQueue = new PaymentRetryQueue();

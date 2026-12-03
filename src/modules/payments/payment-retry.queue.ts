import { redis } from '../../shared/redis/client.js';

export const PAYMENT_RETRY_QUEUE = 'queue:payment_retries';

export class PaymentRetryQueue {
  async push(sagaStepId: string): Promise<void> {
    await redis.lpush(PAYMENT_RETRY_QUEUE, JSON.stringify({ saga_step_id: sagaStepId }));
  }
}

export const paymentRetryQueue = new PaymentRetryQueue();

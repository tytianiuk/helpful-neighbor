import { env } from '../../config/env.js';

export interface GatewayResult {
  gatewayTxId: string;
}

/** Порт платіжного шлюзу. Суми — цілі копійки; idempotencyKey = `{order_id}:{step_type}`. */
export interface PaymentGateway {
  hold(amount: number, idempotencyKey: string): Promise<GatewayResult>;
  capture(amount: number, idempotencyKey: string): Promise<GatewayResult>;
  payout(amount: number, idempotencyKey: string): Promise<GatewayResult>;
  refund(amount: number, idempotencyKey: string): Promise<GatewayResult>;
}

/**
 * Локальна заглушка до появи реального HTTP-адаптера. У production відмовляє,
 * щоб замовлення не публікувались без фактичного блокування коштів.
 */
export class StubPaymentGateway implements PaymentGateway {
  private async succeed(idempotencyKey: string): Promise<GatewayResult> {
    if (env.NODE_ENV === 'production') {
      throw new Error('Платіжний адаптер не налаштовано: заглушка недоступна в production');
    }
    return { gatewayTxId: `stub_${idempotencyKey}` };
  }

  hold(_amount: number, idempotencyKey: string) {
    return this.succeed(idempotencyKey);
  }

  capture(_amount: number, idempotencyKey: string) {
    return this.succeed(idempotencyKey);
  }

  payout(_amount: number, idempotencyKey: string) {
    return this.succeed(idempotencyKey);
  }

  refund(_amount: number, idempotencyKey: string) {
    return this.succeed(idempotencyKey);
  }
}

export const paymentGateway: PaymentGateway = new StubPaymentGateway();

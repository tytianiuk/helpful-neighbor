import type { GatewayResult, HoldState, HostedCheckout, PaymentGateway, PaymentRef } from './payment-gateway.js';

export type MockOperation = 'hold' | 'capture' | 'payout' | 'refund';

export interface MockGatewayOptions {
  asyncHold?: boolean;
  /** Операції, що завершуються відмовою (PAYMENT_MOCK_FAIL). */
  failing?: readonly MockOperation[];
}

/** Офлайн-шлюз без грошей (ADR_013). Стану не має: той самий ключ дає той самий результат. */
export class MockPaymentGateway implements PaymentGateway, HostedCheckout {
  constructor(private readonly options: MockGatewayOptions = {}) {}

  async hold(_amount: number, idempotencyKey: string, _ref: PaymentRef): Promise<GatewayResult> {
    const result = this.run('hold', idempotencyKey);
    return this.options.asyncHold ? { ...result, pending: { checkoutUrl: null } } : result;
  }

  async capture(_amount: number, idempotencyKey: string, _ref: PaymentRef): Promise<GatewayResult> {
    return this.run('capture', idempotencyKey);
  }

  async payout(_amount: number, idempotencyKey: string, _ref: PaymentRef): Promise<GatewayResult> {
    return { gatewayTxId: this.run('payout', idempotencyKey).gatewayTxId.replace('mock_', 'sim_po_') };
  }

  async refund(_amount: number, idempotencyKey: string, _ref: PaymentRef): Promise<GatewayResult> {
    return this.run('refund', idempotencyKey);
  }

  /** Mock не пам'ятає оплат: підтвердження приходить лише подією (mock-payment або вебхук). */
  async holdState(_sessionId: string): Promise<HoldState> {
    return { state: 'open', checkoutUrl: null };
  }

  async expireHold(_sessionId: string, _idempotencyKey: string): Promise<void> {}

  private run(operation: MockOperation, idempotencyKey: string): GatewayResult {
    if (this.options.failing?.includes(operation)) {
      throw new Error(`Mock-шлюз: відмова операції ${operation}`);
    }
    return { gatewayTxId: `mock_${idempotencyKey}` };
  }
}

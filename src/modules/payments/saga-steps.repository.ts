import type { Pool } from 'pg';
import { pool, type Queryable } from '../../shared/database/pool.js';

export type SagaStepType = 'HOLD' | 'CAPTURE' | 'PAYOUT' | 'REFUND';
export type SagaStepStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'COMPENSATED';

export interface SagaStepRow {
  id: string;
  order_id: string;
  step_type: SagaStepType;
  status: SagaStepStatus;
  amount: number;
  idempotency_key: string;
  /** ID операції в шлюзі; у PENDING HOLD — ID сесії оплати. */
  gateway_tx_id?: string | null;
  /** Непорожнє в PENDING-кроці означає, що повтор уже передано черзі. */
  error_message?: string | null;
}

export type SagaStepHistoryRow = Pick<SagaStepRow, 'order_id' | 'step_type' | 'status' | 'amount'> & {
  created_at: Date;
};

const COLUMNS = 'id, order_id, step_type, status, amount, idempotency_key, gateway_tx_id, error_message';

export class SagaStepsRepository {
  /** Повторна вставка того самого кроку (гонка «відповідь API ↔ вебхук») повертає наявний рядок. */
  async insertPending(orderId: string, stepType: SagaStepType, amount: number, db: Queryable): Promise<SagaStepRow> {
    const result = await (db as Pool).query<SagaStepRow>(
      `INSERT INTO saga_steps (order_id, step_type, status, amount, idempotency_key)
       VALUES ($1, $2, 'PENDING', $3, $4)
       ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
       RETURNING ${COLUMNS}`,
      [orderId, stepType, amount, `${orderId}:${stepType}`],
    );
    return result.rows[0]!;
  }

  async find(orderId: string, stepType: SagaStepType, db: Queryable = pool): Promise<SagaStepRow | null> {
    const result = await (db as Pool).query<SagaStepRow>(
      `SELECT ${COLUMNS} FROM saga_steps WHERE order_id = $1 AND step_type = $2`,
      [orderId, stepType],
    );
    return result.rows[0] ?? null;
  }

  /** Історія кроків для GDPR-експорту: без службових помилок та ідентифікаторів шлюзу. */
  async listByOrderIds(orderIds: string[], db: Queryable = pool): Promise<SagaStepHistoryRow[]> {
    const result = await (db as Pool).query<SagaStepHistoryRow>(
      `SELECT order_id, step_type, status, amount, created_at
         FROM saga_steps WHERE order_id = ANY($1::uuid[])
        ORDER BY created_at, ctid`,
      [orderIds],
    );
    return result.rows;
  }

  async findById(stepId: string, db: Queryable = pool): Promise<SagaStepRow | null> {
    const result = await (db as Pool).query<SagaStepRow>(`SELECT ${COLUMNS} FROM saga_steps WHERE id = $1`, [stepId]);
    return result.rows[0] ?? null;
  }

  async markSucceeded(stepId: string, gatewayTxId: string, db: Queryable = pool): Promise<void> {
    await (db as Pool).query(
      `UPDATE saga_steps SET status = 'SUCCEEDED', gateway_tx_id = $2, error_message = NULL WHERE id = $1`,
      [stepId, gatewayTxId],
    );
  }

  async markFailed(stepId: string, errorMessage: string, db: Queryable = pool): Promise<void> {
    await (db as Pool).query(
      `UPDATE saga_steps SET status = 'FAILED', error_message = $2 WHERE id = $1 AND status = 'PENDING'`,
      [stepId, errorMessage],
    );
  }

  /** Тимчасовий збій: крок лишається PENDING, фіксується тільки причина. Завершений крок не змінюється. */
  async recordError(stepId: string, errorMessage: string, db: Queryable = pool): Promise<void> {
    await (db as Pool).query(`UPDATE saga_steps SET error_message = $2 WHERE id = $1 AND status = 'PENDING'`, [
      stepId,
      errorMessage,
    ]);
  }

  /** Крок чекає на підтвердження шлюзу: запам'ятовується ID сесії. */
  async setGatewayTx(stepId: string, gatewayTxId: string, db: Queryable = pool): Promise<void> {
    await (db as Pool).query(`UPDATE saga_steps SET gateway_tx_id = $2 WHERE id = $1 AND status = 'PENDING'`, [
      stepId,
      gatewayTxId,
    ]);
  }

  /** Шлюз повідомив про відмову вже після прийняття запиту (refund.failed). */
  async markRejected(stepId: string, errorMessage: string, db: Queryable = pool): Promise<void> {
    await (db as Pool).query(`UPDATE saga_steps SET status = 'FAILED', error_message = $2 WHERE id = $1`, [
      stepId,
      errorMessage,
    ]);
  }

  async compensateHold(orderId: string, db: Queryable = pool): Promise<void> {
    await (db as Pool).query(
      `UPDATE saga_steps SET status = 'COMPENSATED'
        WHERE order_id = $1 AND step_type = 'HOLD' AND status = 'SUCCEEDED'`,
      [orderId],
    );
  }
}

export const sagaStepsRepository = new SagaStepsRepository();

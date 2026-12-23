import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { pool, type Queryable } from './pool.js';

export interface IdempotencyScope {
  userGuid: string;
  key: string;
  operation: string;
  requestHash: string;
}

export interface IdempotencyRecord {
  operation: string;
  request_hash: string;
  order_id: string | null;
  status_code: number | null;
  response_body: unknown;
}

/** Хеш параметрів запиту. Передавати сюди PII (точну адресу тощо) заборонено. */
export function hashRequest(params: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(params), 'utf8').digest('hex');
}

export class IdempotencyRepository {
  /**
   * Резервує ключ. Викликати в тій самій транзакції, що й зміна стану:
   * паралельний дублікат блокується на первинному ключі до коміту/відкату першого.
   */
  async claim(scope: IdempotencyScope, db: Queryable): Promise<boolean> {
    const result = await (db as Pool).query(
      `INSERT INTO idempotency_keys (user_guid, idem_key, operation, request_hash)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_guid, idem_key) DO NOTHING`,
      [scope.userGuid, scope.key, scope.operation, scope.requestHash],
    );
    return result.rowCount === 1;
  }

  async find(userGuid: string, key: string, db: Queryable = pool): Promise<IdempotencyRecord | null> {
    const result = await (db as Pool).query<IdempotencyRecord>(
      `SELECT operation, request_hash, order_id, status_code, response_body
         FROM idempotency_keys
        WHERE user_guid = $1 AND idem_key = $2`,
      [userGuid, key],
    );
    return result.rows[0] ?? null;
  }

  async linkOrder(scope: IdempotencyScope, orderId: string, db: Queryable): Promise<void> {
    await (db as Pool).query(`UPDATE idempotency_keys SET order_id = $3 WHERE user_guid = $1 AND idem_key = $2`, [
      scope.userGuid,
      scope.key,
      orderId,
    ]);
  }

  async saveResponse(
    scope: IdempotencyScope,
    orderId: string,
    statusCode: number,
    body: unknown,
    db: Queryable,
  ): Promise<void> {
    await (db as Pool).query(
      `UPDATE idempotency_keys
          SET order_id = $3, status_code = $4, response_body = $5
        WHERE user_guid = $1 AND idem_key = $2`,
      [scope.userGuid, scope.key, orderId, statusCode, JSON.stringify(body)],
    );
  }
}

export const idempotencyRepository = new IdempotencyRepository();

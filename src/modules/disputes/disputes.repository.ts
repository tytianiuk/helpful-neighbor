import type { Pool } from 'pg';
import { pool, type Queryable } from '../../shared/database/pool.js';
import type { OrderStatus } from '../orders/order.fsm.js';
import type { OrderCategory } from '../orders/orders.repository.js';

export type DisputeResolution = 'PAYOUT_EXECUTOR' | 'REFUND_CUSTOMER';

export interface DisputeDetailsRow {
  id: string;
  order_id: string;
  opened_by_guid: string;
  moderator_guid: string | null;
  reason: string;
  resolution: DisputeResolution | null;
  created_at: Date;
  resolved_at: Date | null;
  order_status: OrderStatus;
  customer_guid: string;
  executor_guid: string | null;
  category: OrderCategory;
  description: string;
  reward_amount: number;
  photo_s3_key: string | null;
}

const SELECT_DETAILS = `SELECT d.id, d.order_id, d.opened_by_guid, d.moderator_guid, d.reason, d.resolution,
       d.created_at, d.resolved_at, o.status AS order_status, o.customer_guid, o.executor_guid,
       o.category, o.description, o.reward_amount, o.photo_s3_key
  FROM disputes d
  JOIN orders o ON o.id = d.order_id`;

export class DisputesRepository {
  async findById(disputeId: string, db: Queryable = pool): Promise<DisputeDetailsRow | null> {
    const result = await (db as Pool).query<DisputeDetailsRow>(`${SELECT_DETAILS} WHERE d.id = $1`, [disputeId]);
    return result.rows[0] ?? null;
  }

  /** Спір на замовлення щонайбільше один (disputes.order_id UNIQUE). */
  async findIdByOrderId(orderId: string, db: Queryable = pool): Promise<string | null> {
    const result = await (db as Pool).query<{ id: string }>('SELECT id FROM disputes WHERE order_id = $1', [orderId]);
    return result.rows[0]?.id ?? null;
  }

  async listOpen(db: Queryable = pool): Promise<DisputeDetailsRow[]> {
    const result = await (db as Pool).query<DisputeDetailsRow>(
      `${SELECT_DETAILS} WHERE d.resolved_at IS NULL ORDER BY d.created_at LIMIT 100`,
    );
    return result.rows;
  }

  /** Спори замовлень, де користувач замовник або виконавець (GDPR-експорт). */
  async listByParticipant(userGuid: string, db: Queryable = pool): Promise<DisputeDetailsRow[]> {
    const result = await (db as Pool).query<DisputeDetailsRow>(
      `${SELECT_DETAILS} WHERE o.customer_guid = $1 OR o.executor_guid = $1 ORDER BY d.created_at`,
      [userGuid],
    );
    return result.rows;
  }

  /**
   * Чи є користувач учасником відкритого спору. Блокує замовлення, де спір є або може з'явитися,
   * щоб паралельне відкриття спору не проскочило між перевіркою та видаленням акаунта.
   */
  async lockAndCheckOpenByParticipant(userGuid: string, db: Queryable): Promise<boolean> {
    const result = await (db as Pool).query<{ status: OrderStatus }>(
      `SELECT status FROM orders
        WHERE (customer_guid = $1 OR executor_guid = $1)
          AND status IN ('PENDING_CONFIRMATION', 'DISPUTED')
        ORDER BY id
          FOR UPDATE`,
      [userGuid],
    );
    return result.rows.some((row) => row.status === 'DISPUTED');
  }

  /** GDPR: вільний текст причини може містити PII, тому затирається разом з акаунтом. */
  async redactReasonsByUser(userGuid: string, db: Queryable): Promise<number> {
    const result = await (db as Pool).query(
      `UPDATE disputes d
          SET reason = '[REDACTED]'
         FROM orders o
        WHERE o.id = d.order_id AND (d.opened_by_guid = $1 OR o.customer_guid = $1 OR o.executor_guid = $1)`,
      [userGuid],
    );
    return result.rowCount ?? 0;
  }

  async insert(orderId: string, openedByGuid: string, reason: string, db: Queryable): Promise<string> {
    const result = await (db as Pool).query<{ id: string }>(
      `INSERT INTO disputes (order_id, opened_by_guid, reason) VALUES ($1, $2, $3) RETURNING id`,
      [orderId, openedByGuid, reason],
    );
    return result.rows[0]!.id;
  }

  async resolve(orderId: string, moderatorGuid: string, resolution: DisputeResolution, db: Queryable): Promise<string | null> {
    const result = await (db as Pool).query<{ id: string }>(
      `UPDATE disputes
          SET moderator_guid = $2, resolution = $3, resolved_at = NOW()
        WHERE order_id = $1 AND resolved_at IS NULL
    RETURNING id`,
      [orderId, moderatorGuid, resolution],
    );
    return result.rows[0]?.id ?? null;
  }
}

export const disputesRepository = new DisputesRepository();

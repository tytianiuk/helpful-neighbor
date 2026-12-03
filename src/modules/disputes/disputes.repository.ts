import type { Pool } from 'pg';
import type { Queryable } from '../../shared/database/pool.js';

export type DisputeResolution = 'PAYOUT_EXECUTOR' | 'REFUND_CUSTOMER';

export class DisputesRepository {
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

import type { Pool, QueryResultRow } from 'pg';
import { pool, type Queryable } from '../../shared/database/pool.js';
import { isTerminal, type OrderStatus } from './order.fsm.js';

export type OrderCategory = 'PET_WALKING' | 'DELIVERY' | 'HOUSEHOLD';

export interface OrderRow {
  id: string;
  customer_guid: string;
  executor_guid: string | null;
  category: OrderCategory;
  description: string;
  reward_amount: number;
  status: OrderStatus;
  approx_lat: number;
  approx_lng: number;
  photo_s3_key: string | null;
  search_expires_at: Date | null;
  confirm_deadline_at: Date | null;
  created_at: Date;
  closed_at: Date | null;
}

export interface StatusHistoryRow {
  action: string;
  created_at: Date;
  metadata: Record<string, unknown>;
}

export interface NearbyOrderRow {
  id: string;
  category: OrderCategory;
  description: string;
  reward_amount: number;
  approx_lat: number;
  approx_lng: number;
  search_expires_at: Date;
  distance_meters: number;
}

export interface InsertOrderInput {
  customerGuid: string;
  category: OrderCategory;
  description: string;
  rewardAmount: number;
  approxLat: number;
  approxLng: number;
  idempotencyKey: string;
}

/** Умови, які мають виконуватися на рівні SQL разом із перевіркою попереднього статусу. */
export interface TransitionGuard {
  customerGuid?: string;
  executorGuid?: string;
  /** search_expires_at уже минув (SearchTimeout). */
  searchExpired?: boolean;
  /** confirm_deadline_at уже минув (AutoConfirm). */
  confirmExpired?: boolean;
  /** Вікно спору ще відкрите. */
  confirmOpen?: boolean;
}

export interface TransitionPatch {
  photoS3Key?: string;
}

const COLUMNS = `id, customer_guid, executor_guid, category, description, reward_amount, status,
  approx_lat, approx_lng, photo_s3_key, search_expires_at, confirm_deadline_at, created_at, closed_at`;

async function run<R extends QueryResultRow>(db: Queryable, text: string, params: unknown[] = []) {
  return (db as Pool).query<R>(text, params);
}

export class OrdersRepository {
  async insert(input: InsertOrderInput, db: Queryable): Promise<OrderRow> {
    const result = await run<OrderRow>(
      db,
      `INSERT INTO orders (customer_guid, category, description, reward_amount, status, approx_lat, approx_lng, idempotency_key)
       VALUES ($1, $2, $3, $4, 'PENDING_PAYMENT', $5, $6, $7)
       RETURNING ${COLUMNS}`,
      [
        input.customerGuid,
        input.category,
        input.description,
        input.rewardAmount,
        input.approxLat,
        input.approxLng,
        input.idempotencyKey,
      ],
    );
    return result.rows[0]!;
  }

  async insertOrderPii(orderId: string, exactAddressEnc: Buffer, db: Queryable): Promise<void> {
    await run(db, `INSERT INTO order_pii (order_id, exact_address_enc) VALUES ($1, $2)`, [orderId, exactAddressEnc]);
  }

  async findExactAddressEnc(orderId: string, db: Queryable = pool): Promise<Buffer | null> {
    const result = await run<{ exact_address_enc: Buffer | null }>(
      db,
      `SELECT exact_address_enc FROM order_pii WHERE order_id = $1`,
      [orderId],
    );
    return result.rows[0]?.exact_address_enc ?? null;
  }

  async findExactAddressesEnc(orderIds: string[], db: Queryable = pool): Promise<Map<string, Buffer | null>> {
    const result = await run<{ order_id: string; exact_address_enc: Buffer | null }>(
      db,
      `SELECT order_id, exact_address_enc FROM order_pii WHERE order_id = ANY($1::uuid[])`,
      [orderIds],
    );
    return new Map(result.rows.map((row) => [row.order_id, row.exact_address_enc]));
  }

  async wipeOrderPii(orderId: string, db: Queryable): Promise<void> {
    await run(db, `UPDATE order_pii SET exact_address_enc = NULL, wiped_at = NOW() WHERE order_id = $1`, [orderId]);
  }

  async findById(orderId: string, db: Queryable = pool, forUpdate = false): Promise<OrderRow | null> {
    const result = await run<OrderRow>(
      db,
      `SELECT ${COLUMNS} FROM orders WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [orderId],
    );
    return result.rows[0] ?? null;
  }

  /** Атомарне бронювання: з двох одночасних запитів рядок отримає лише один. */
  async accept(orderId: string, executorGuid: string, db: Queryable): Promise<OrderRow | null> {
    const result = await run<OrderRow>(
      db,
      `UPDATE orders
          SET status = 'ACCEPTED', executor_guid = $2
        WHERE id = $1
          AND status = 'SEARCHING'
          AND executor_guid IS NULL
          AND customer_guid <> $2
          AND search_expires_at > NOW()
    RETURNING ${COLUMNS}`,
      [orderId, executorGuid],
    );
    return result.rows[0] ?? null;
  }

  /** Умовний перехід: повертає null, якщо попередній статус або guard не збігаються. */
  async transition(
    orderId: string,
    from: OrderStatus,
    to: OrderStatus,
    db: Queryable,
    guard: TransitionGuard = {},
    patch: TransitionPatch = {},
  ): Promise<OrderRow | null> {
    const params: unknown[] = [orderId, from, to];
    const param = (value: unknown) => `$${params.push(value)}`;

    const set = ['status = $3'];
    if (to === 'SEARCHING') set.push(`search_expires_at = NOW() + INTERVAL '15 minutes'`);
    if (to === 'PENDING_CONFIRMATION') set.push(`confirm_deadline_at = NOW() + INTERVAL '2 hours'`);
    if (isTerminal(to)) set.push('closed_at = NOW()');
    if (patch.photoS3Key !== undefined) set.push(`photo_s3_key = ${param(patch.photoS3Key)}`);

    const where = ['id = $1', 'status = $2'];
    if (guard.customerGuid !== undefined) where.push(`customer_guid = ${param(guard.customerGuid)}`);
    if (guard.executorGuid !== undefined) where.push(`executor_guid = ${param(guard.executorGuid)}`);
    if (guard.searchExpired) where.push('search_expires_at <= NOW()');
    if (guard.confirmExpired) where.push('confirm_deadline_at <= NOW()');
    if (guard.confirmOpen) where.push('confirm_deadline_at > NOW()');

    const result = await run<OrderRow>(
      db,
      `UPDATE orders SET ${set.join(', ')} WHERE ${where.join(' AND ')} RETURNING ${COLUMNS}`,
      params,
    );
    return result.rows[0] ?? null;
  }

  async findExpiredSearchIds(limit: number, db: Queryable = pool): Promise<string[]> {
    const result = await run<{ id: string }>(
      db,
      `SELECT id FROM orders WHERE status = 'SEARCHING' AND search_expires_at <= NOW()
        ORDER BY search_expires_at LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => row.id);
  }

  /** Замовлення, не оплачені за 30 хв (order-fsm.md). */
  async findStalePaymentIds(limit: number, db: Queryable = pool): Promise<string[]> {
    const result = await run<{ id: string }>(
      db,
      `SELECT id FROM orders WHERE status = 'PENDING_PAYMENT' AND created_at <= NOW() - INTERVAL '30 minutes'
        ORDER BY created_at LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => row.id);
  }

  async findExpiredConfirmationIds(limit: number, db: Queryable = pool): Promise<string[]> {
    const result = await run<{ id: string }>(
      db,
      `SELECT id FROM orders WHERE status = 'PENDING_CONFIRMATION' AND confirm_deadline_at <= NOW()
        ORDER BY confirm_deadline_at LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => row.id);
  }

  /** Усі замовлення, де користувач замовник або виконавець (GDPR-експорт, без LIMIT). */
  async listAllByParticipant(userGuid: string, db: Queryable = pool): Promise<OrderRow[]> {
    const result = await run<OrderRow>(
      db,
      `SELECT ${COLUMNS} FROM orders WHERE customer_guid = $1 OR executor_guid = $1 ORDER BY created_at`,
      [userGuid],
    );
    return result.rows;
  }

  /**
   * `metadata` не повинна містити PII. actorGuid = null для системних таймерів,
   * orderId = null для подій поза замовленням.
   */
  async insertAudit(
    orderId: string | null,
    actorGuid: string | null,
    action: string,
    metadata: Record<string, unknown>,
    db: Queryable,
  ): Promise<void> {
    await run(db, `INSERT INTO audit_logs (order_id, actor_guid, action, metadata) VALUES ($1, $2, $3, $4)`, [
      orderId,
      actorGuid,
      action,
      JSON.stringify(metadata),
    ]);
  }

  /** Створення та переходи FSM замовлення з audit_logs, від найстаріших; actor_guid не читається. */
  async listStatusHistory(orderId: string, db: Queryable = pool): Promise<StatusHistoryRow[]> {
    const result = await run<StatusHistoryRow>(
      db,
      `SELECT action, created_at, metadata
         FROM audit_logs
        WHERE order_id = $1 AND action IN ('ORDER_CREATED', 'ORDER_STATUS_CHANGED')
        ORDER BY created_at, ctid`,
      [orderId],
    );
    return result.rows;
  }

  /** Вільні доручення в радіусі (haversine по округлених координатах), без власних. */
  async findNearby(
    input: { lat: number; lng: number; radiusMeters: number; excludeCustomerGuid: string },
    db: Queryable = pool,
  ): Promise<NearbyOrderRow[]> {
    const result = await run<NearbyOrderRow>(
      db,
      `SELECT *
         FROM (
           SELECT id, category, description, reward_amount, approx_lat, approx_lng, search_expires_at,
                  ROUND(2 * 6371000 * ASIN(SQRT(LEAST(1,
                    POWER(SIN(RADIANS(approx_lat - $1::float8) / 2), 2) +
                    COS(RADIANS($1::float8)) * COS(RADIANS(approx_lat)) *
                    POWER(SIN(RADIANS(approx_lng - $2::float8) / 2), 2)
                  ))))::int AS distance_meters
             FROM orders
            WHERE status = 'SEARCHING'
              AND search_expires_at > NOW()
              AND customer_guid <> $3
         ) AS candidates
        WHERE distance_meters <= $4
        ORDER BY distance_meters
        LIMIT 100`,
      [input.lat, input.lng, input.excludeCustomerGuid, input.radiusMeters],
    );
    return result.rows;
  }

  async list(
    userGuid: string,
    filter: { role?: 'customer' | 'executor'; status?: 'active' | 'history' },
    db: Queryable = pool,
  ): Promise<OrderRow[]> {
    const owner =
      filter.role === 'customer'
        ? 'customer_guid = $1'
        : filter.role === 'executor'
          ? 'executor_guid = $1'
          : '(customer_guid = $1 OR executor_guid = $1)';
    const closed = `status IN ('COMPLETED', 'CANCELLED')`;
    const status = filter.status === 'history' ? ` AND ${closed}` : filter.status === 'active' ? ` AND NOT ${closed}` : '';

    const result = await run<OrderRow>(
      db,
      `SELECT ${COLUMNS} FROM orders WHERE ${owner}${status} ORDER BY created_at DESC LIMIT 100`,
      [userGuid],
    );
    return result.rows;
  }
}

export const ordersRepository = new OrdersRepository();

import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { env } from '../../config/env.js';

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  // eslint-disable-next-line no-console
  console.error('Неочікувана помилка неактивного клієнта PostgreSQL:', err);
});

export type Queryable = Pick<Pool | PoolClient, 'query'>;

export async function query<R extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<QueryResult<R>> {
  return pool.query<R>(text, params);
}

/**
 * Виконує колбек в ACID-транзакції (BEGIN/COMMIT/ROLLBACK).
 * Клієнт гарантовано повертається в пул.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // eslint-disable-next-line no-console
      console.error('Помилка ROLLBACK:', rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function checkPostgres(): Promise<void> {
  await pool.query('SELECT 1');
}

export async function closePool(): Promise<void> {
  await pool.end();
}

import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePool, pool } from './pool.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
// src/shared/database → ../../../migrations (аналогічно для dist/shared/database)
const MIGRATIONS_DIR = path.resolve(currentDir, '../../../migrations');

const MIGRATION_LOCK_ID = 727_001;

async function runMigrations(): Promise<void> {
  const client = await pool.connect();
  try {
    // Запобігаємо паралельному запуску міграцій з кількох інстансів
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    const appliedRes = await client.query<{ filename: string }>('SELECT filename FROM schema_migrations');
    const applied = new Set(appliedRes.rows.map((r) => r.filename));

    let appliedNow = 0;
    for (const file of files) {
      if (applied.has(file)) {
        // eslint-disable-next-line no-console
        console.log(`⏭  ${file} — вже застосовано`);
        continue;
      }

      const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        await client.query('COMMIT');
        appliedNow += 1;
        // eslint-disable-next-line no-console
        console.log(`✅ ${file} — застосовано`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Міграція ${file} завершилась помилкою: ${(err as Error).message}`);
      }
    }

    // eslint-disable-next-line no-console
    console.log(`Готово. Нових міграцій: ${appliedNow}, усього файлів: ${files.length}.`);
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
    } finally {
      client.release();
    }
  }
}

runMigrations()
  .then(() => closePool())
  .catch(async (err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    await closePool().catch(() => undefined);
    process.exit(1);
  });

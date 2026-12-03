import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

/** Перестворює тестову БД із DATABASE_URL та застосовує всі міграції. */
export async function recreateTestDatabase(): Promise<void> {
  const target = new URL(process.env.DATABASE_URL!);
  const name = target.pathname.slice(1);
  if (!name.endsWith('_test')) {
    throw new Error(`Відмова перестворювати не тестову БД: ${name}`);
  }

  const adminUrl = new URL(target);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const client = new pg.Client({ connectionString: target.toString() });
  await client.connect();
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    await client.query(await readFile(path.join(MIGRATIONS_DIR, file), 'utf8'));
  }
  await client.end();
}

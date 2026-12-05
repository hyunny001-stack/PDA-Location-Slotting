import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { connectionConfig, transaction } from '../server/db.js';

export async function migrate(pool) {
  const source = await readFile(new URL('../db/migrations/0001_init.sql', import.meta.url), 'utf8');
  const checksum = createHash('sha256').update(source).digest('hex');
  return transaction(pool, async client => {
    await client.query("select pg_advisory_xact_lock(8024604421001)");
    await client.query(`create table if not exists public.slotting_migrations (
      name text primary key, checksum text not null, applied_at timestamptz not null default now())`);
    const { rows: ledger } = await client.query('select name, checksum from public.slotting_migrations');
    if (ledger.length) {
      if (ledger.length !== 1 || ledger[0].name !== '0001_init' || ledger[0].checksum !== checksum) throw new Error('Migration history mismatch');
      return false;
    }
    await client.query(source);
    await client.query('insert into public.slotting_migrations(name,checksum) values ($1,$2)', ['0001_init', checksum]);
    return true;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let pool;
  try {
    const config = connectionConfig(process.env.DATABASE_URL_UNPOOLED);
    if (config.host.includes('-pooler.')) throw new Error('Use direct owner URL');
    pool = new pg.Pool(config);
    console.log((await migrate(pool)) ? 'Applied 0001_init' : '0001_init already applied');
  } catch {
    console.error('Migration failed; verify the owner connection, target, and migration history.');
    process.exitCode = 1;
  } finally { await pool?.end(); }
}

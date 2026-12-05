import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { connectionConfig, transaction } from '../server/db.js';

const tables = {
  item_mappings: 'id,item_code,from_location,to_locations,to_quantities,to_display,status,claimed_by,claimed_at,created_at,updated_at',
  placement_logs: 'id,mapping_id,item_code,from_location,scanned_to,to_display,result,idempotency_key,pda_ua,logged_at',
};
const pageSize = 500;

async function readTable(base, key, table, fetcher) {
  const url = new URL(`/rest/v1/${table}`, base);
  url.search = new URLSearchParams({ select: tables[table], order: 'id.asc' });
  const records = [];
  let expected;
  const ids = new Set();
  do {
    const offset = records.length;
    const response = await fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(20_000), headers: {
      apikey: key, Authorization: `Bearer ${key}`, Prefer: 'count=exact', Range: `${offset}-${offset + pageSize - 1}`, 'Range-Unit': 'items',
    } });
    if (!response.ok) throw new Error(`Source read failed for ${table}`);
    const total = /\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    const count = Number(total?.[1]);
    const page = await response.json();
    if (!Number.isSafeInteger(count) || expected !== undefined && count !== expected || !Array.isArray(page) ||
        (!page.length && offset < count) || offset + page.length > count) throw new Error(`Source pagination changed for ${table}`);
    expected = count;
    const columns = tables[table].split(',');
    for (const record of page) {
      if (!record || !columns.every(column => Object.hasOwn(record, column)) || typeof record.id !== 'string' || ids.has(record.id)) {
        throw new Error(`Unexpected source rows for ${table}`);
      }
      ids.add(record.id);
      records.push(record);
    }
  } while (records.length < expected);
  return records;
}

export async function transfer({ env = process.env, dryRun = false, fetcher = fetch, openTarget = config => new pg.Pool(config) } = {}) {
  const base = new URL(env.SUPABASE_URL);
  if (base.protocol !== 'https:' || base.username || base.password || !env.SUPABASE_ANON_KEY) throw new Error('Source configuration invalid');
  const source = {};
  for (const table of Object.keys(tables)) source[table] = await readTable(base, env.SUPABASE_ANON_KEY, table, fetcher);
  if (dryRun) return Object.fromEntries(Object.entries(source).map(([table, records]) => [table, records.length]));
  const pool = openTarget(connectionConfig(env.DATABASE_URL));
  try {
    return await transaction(pool, async client => {
      // No concurrent target writers during copy + verification; conflicts never overwrite existing data.
      await client.query('lock table public.item_mappings, public.placement_logs in share row exclusive mode');
      const report = {};
      for (const [table, columns] of Object.entries(tables)) {
        const stage = `pg_temp.source_${table}`;
        await client.query(`create temp table ${stage} (like public.${table}) on commit drop`);
        for (let offset = 0; offset < source[table].length; offset += pageSize) {
          await client.query(`insert into ${stage} (${columns}) select ${columns}
            from jsonb_populate_recordset(null::public.${table}, $1::jsonb)`, [JSON.stringify(source[table].slice(offset, offset + pageSize))]);
        }
        await client.query(`insert into public.${table} (${columns}) select ${columns} from ${stage} on conflict (id) do nothing`);
        // PostgreSQL normalizes timestamptz/arrays identically on both sides, with microseconds intact.
        const summary = async relation => (await client.query(`select count(*)::int as count,
          encode(sha256(convert_to(coalesce(string_agg(to_jsonb(r)::text, E'\\n' order by id), ''), 'UTF8')), 'hex') as checksum
          from (select ${columns} from ${relation}) r`)).rows[0];
        const staged = await summary(stage);
        const copied = await summary(`public.${table}`);
        if (staged.count !== source[table].length || copied.count !== staged.count || copied.checksum !== staged.checksum) {
          throw new Error(`Target verification mismatch for ${table}`);
        }
        report[table] = copied;
      }
      return report;
    });
  } finally { await pool.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 1 || args[0] !== '--dry-run')) throw new Error('Unsupported argument');
    console.log(JSON.stringify(await transfer({ dryRun: args[0] === '--dry-run' }), null, 2));
  } catch {
    console.error('Transfer failed. Check source access, target identity, schema, and whether existing target rows differ.');
    process.exitCode = 1;
  }
}

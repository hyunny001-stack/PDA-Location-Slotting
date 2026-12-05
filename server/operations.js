import { transaction } from './db.js';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const invalid = () => { throw new HttpError(400, 'INVALID_INPUT'); };
const conflict = () => { throw new HttpError(409, 'CONFLICT'); };
const valid = (v, min = 1, max = 120) => typeof v === 'string' && !v.includes('\0') && v.trim().length >= min && v.length <= max;
const text = (v, min, max) => valid(v, min, max) ? v : invalid();
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v) ? v.toLowerCase() : invalid();
const ids = v => Array.isArray(v) && v.length > 0 && v.length <= 5000 ? v.map(uuid) : invalid();
const status = v => ['active', 'completed', 'cancelled'].includes(v) ? v : invalid();
const device = v => text(v, 8);
const rows = async (db, sql, ...args) => (await db.query(sql, args)).rows;
const mappingFields = 'id, item_code, from_location, to_locations, to_quantities, to_display, status, created_at, updated_at';

function normalizeMappings(input, merge) {
  if (Array.isArray(input) !== merge) invalid();
  const list = merge ? input : [input];
  if (!list.length || list.length > 5000) invalid();
  let locations = 0;
  const seen = new Set();
  return list.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) invalid();
    const { item_code, from_location, to_locations, to_quantities } = row;
    text(item_code); text(from_location);
    if (!Array.isArray(to_locations) || !to_locations.length || (locations += to_locations.length) > 5000 ||
        !Array.isArray(to_quantities) || to_locations.length !== to_quantities.length ||
        !to_locations.every(v => valid(v) && v === v.trim() && !v.includes('~')) ||
        new Set(to_locations.map(v => v.trim().toLowerCase())).size !== to_locations.length ||
        !to_quantities.every(v => Number.isInteger(v) && v >= 1 && v <= 2147483647)) invalid();
    const key = JSON.stringify([item_code, from_location]);
    if (seen.has(key)) invalid();
    seen.add(key);
    if (row.status !== undefined && row.status !== 'active' || row.claimed_by != null || row.claimed_at != null) invalid();
    const updated_at = row.updated_at ?? new Date().toISOString();
    if (!valid(updated_at, 1, 40) || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(updated_at) || !Number.isFinite(Date.parse(updated_at))) invalid();
    const to_display = row.to_display === undefined ? to_locations.join(', ') : text(row.to_display, 1, 610_000);
    return { item_code, from_location, to_locations, to_quantities, to_display, updated_at };
  });
}

export async function writeMappings(db, input, merge) {
  const data = normalizeMappings(input, merge);
  // Two fixed statements: integration creation must not silently overwrite a conflicting mapping.
  const action = merge ? `do update set to_locations=excluded.to_locations, to_quantities=excluded.to_quantities,
    to_display=excluded.to_display, status='active', claimed_by=null, claimed_at=null, updated_at=excluded.updated_at` : 'do nothing';
  const result = await rows(db, `insert into public.item_mappings
    (item_code, from_location, to_locations, to_quantities, to_display, status, updated_at)
    select item_code, from_location, to_locations, to_quantities, to_display, 'active', updated_at
    from jsonb_to_recordset($1::jsonb) as x(item_code text, from_location text, to_locations text[],
      to_quantities int[], to_display text, updated_at timestamptz)
    order by item_code, from_location on conflict (item_code, from_location) ${action} returning ${mappingFields}`, JSON.stringify(data));
  if (!merge && !result.length) conflict();
  return result;
}

async function savePlacement(db, b, request) {
  const id = uuid(b.mapping_id);
  const scanned = text(b.scanned_to, 1, 512).trim();
  const result = ['pass', 'fail'].includes(b.result) ? b.result : invalid();
  const owner = b.device_id == null ? null : device(b.device_id);
  const key = result === 'pass' ? `${id}:PASS:${scanned.toLowerCase()}` : null;
  if (b.idempotency_key !== key || owner && result !== 'pass') invalid();
  const userAgent = (request.headers.get('user-agent') ?? '').slice(0, 1024);
  return transaction(db, async client => {
    const [m] = await rows(client, `select *, (claimed_by is not null and
      (claimed_at is null or claimed_at >= now() - interval '15 minutes')) as leased
      from public.item_mappings where id = $1 for update`, id);
    if (!m) throw new HttpError(404, 'MAPPING_NOT_FOUND');
    if (key && !m.to_locations.some(v => v.trim().toLowerCase() === scanned.toLowerCase())) conflict();
    // Reconcile an already committed PASS without rewriting its timestamp or metadata.
    if (key) {
      const saved = await rows(client, `select id from public.placement_logs
        where idempotency_key=$1 and mapping_id=$2 and result='pass'`, key, id);
      if (saved.length) return saved;
    }
    if (m.status !== 'active' || (owner ? !m.leased || m.claimed_by !== owner : m.leased)) conflict();
    return rows(client, `insert into public.placement_logs
      (mapping_id,item_code,from_location,scanned_to,to_display,result,idempotency_key,pda_ua)
      values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`, id, m.item_code, m.from_location, scanned, m.to_display, result, key, userAgent);
  });
}

export const operations = {
  'GET /api/pda/count': async db => (await rows(db, `select count(*)::int as count from public.item_mappings where status='active'`))[0],
  'GET /api/pda/lookup': (db, _, q) => rows(db, `select ${mappingFields} from public.item_mappings
    where lower(item_code)=lower($1) and status='active' order by from_location,id`, text(q.get('item_code'))),
  'GET /api/pda/status': (db, _, q) => rows(db, 'select status from public.item_mappings where id=$1', uuid(q.get('id'))),
  'POST /api/pda/progress': (db, b) => rows(db, `select scanned_to from public.placement_logs
    where mapping_id=any($1::uuid[]) and result='pass'`, ids(b.ids)),
  'POST /api/pda/claim-next': (db, b) => rows(db, `select ${mappingFields} from public.claim_next_item_mapping($1)`, device(b.p_device_id)),
  'POST /api/pda/claim-by-item': (db, b) => rows(db, `select ${mappingFields} from public.claim_item_mapping_by_item($1,$2,$3)`,
    device(b.p_device_id), text(b.p_item_code), b.p_from_location == null ? null : text(b.p_from_location)),
  'POST /api/pda/renew': async (db, b) => (await rows(db, 'select public.renew_item_mapping_claim($1,$2) as ok', uuid(b.p_mapping_id), device(b.p_device_id)))[0].ok,
  'POST /api/pda/complete': async (db, b) => (await rows(db, 'select public.complete_item_mapping($1,$2) as ok', uuid(b.p_mapping_id), device(b.p_device_id)))[0].ok,
  'POST /api/pda/placement': (db, b, _, req) => savePlacement(db, b, req),
  'GET /api/admin/mappings': (db, _, q) => rows(db, `select m.*, coalesce((select jsonb_agg(jsonb_build_object(
    'result', l.result, 'scanned_to', l.scanned_to)) from public.placement_logs l where l.mapping_id=m.id), '[]') as placement_logs
    from public.item_mappings m where ($1::text is null or m.status=$1) order by m.created_at desc,m.id`,
    q.get('status') == null || q.get('status') === 'all' ? null : status(q.get('status'))),
  'POST /api/admin/upsert': (db, b) => writeMappings(db, b, true),
  'POST /api/admin/status': (db, b) => rows(db, `update public.item_mappings set status=$1, claimed_by=null, claimed_at=null,
    updated_at=now() where id=any($2::uuid[]) returning id`, status(b.status), ids(b.ids)),
  'POST /api/admin/delete': (db, b) => {
    const selected = ids(b.ids);
    return transaction(db, async client => {
      await rows(client, 'select id from public.item_mappings where id=any($1::uuid[]) order by id for update', selected);
      await rows(client, 'delete from public.placement_logs where mapping_id=any($1::uuid[])', selected);
      return rows(client, 'delete from public.item_mappings where id=any($1::uuid[]) returning id', selected);
    });
  },
  'POST /api/integration/upsert': (db, b) => writeMappings(db, b, true),
  'POST /api/integration/mappings': (db, b) => writeMappings(db, b, false),
  'GET /api/integration/mappings': (db, _, q) => rows(db, `select ${mappingFields} from public.item_mappings
    where item_code=$1 and from_location=$2`, text(q.get('item_code')), text(q.get('from_location'))),
  'GET /api/integration/progress': (db, _, q) => rows(db, `select scanned_to from public.placement_logs
    where mapping_id=$1 and result='pass'`, uuid(q.get('mapping_id'))),
};

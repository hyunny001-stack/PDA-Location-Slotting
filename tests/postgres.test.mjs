import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { before, after } from 'node:test';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { migrate } from '../scripts/migrate.mjs';
import { transfer } from '../scripts/migrate-from-supabase.mjs';
import { connectionConfig } from '../server/db.js';
import { makeHandler } from '../server/http.js';

const local = '127.0.0.1';
const role = 'slotting_test_runtime';
const password = () => randomBytes(24).toString('hex');
const origin = 'https://slotting.test';
const env = { ADMIN_USERNAME: 'fixture', ADMIN_PASSWORD: password(), ADMIN_SESSION_SECRET: password(), PDA_INTEGRATION_TOKEN: password() };
let cluster, dir, running, owner, runtime, url, config, api, cookie;

before(async () => {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, local, resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  dir = await mkdtemp(join(tmpdir(), 'slotting-pg-'));
  const ownerPassword = password();
  cluster = new EmbeddedPostgres({ databaseDir: dir, port, user: 'slotting_test_owner', password: ownerPassword,
    initdbFlags: ['--auth-host=scram-sha-256', '--auth-local=scram-sha-256'], onLog() {}, onError() {}, persistent: true });
  await cluster.initialise();
  await cluster.start();
  running = true;
  const base = `@${local}:${port}/postgres?sslmode=disable`;
  url = `postgresql://slotting_test_owner:${ownerPassword}${base}`;
  owner = new pg.Pool(connectionConfig(url));
  assert.equal(await migrate(owner), true);
  const rp = password();
  await owner.query(`create role ${role} login password '${rp}'; revoke create on schema public from public;
    grant usage on schema public to ${role};
    grant select,insert,update,delete on public.item_mappings,public.placement_logs to ${role};
    grant execute on function public.claim_next_item_mapping(text),public.claim_item_mapping_by_item(text,text,text),
      public.renew_item_mapping_claim(uuid,text),public.complete_item_mapping(uuid,text) to ${role}`);
  config = connectionConfig(`postgresql://${role}:${rp}${base}`);
  runtime = new pg.Pool(config);
  api = makeHandler({ database: () => runtime, env });
  const login = await call('admin/login', { id: env.ADMIN_USERNAME, password: env.ADMIN_PASSWORD });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
});

after(async () => {
  try { await Promise.all([runtime?.end(), owner?.end()]); }
  finally {
    if (running) await cluster.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const bearer = { authorization: `Bearer ${env.PDA_INTEGRATION_TOKEN}` };
async function call(path, body, headers) {
  const response = await api(new Request(`${origin}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin, ...(cookie ? { cookie } : {}), ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: response.status, headers: response.headers, data: await response.json() };
}
const mapping = (code, from, to = 'TO-1', qty = 2) => ({ item_code: code, from_location: from, to_locations: [to], to_quantities: [qty], to_display: to });
const claim = p_device_id => ({ p_device_id });
const modify = (p_mapping_id, p_device_id) => ({ p_mapping_id, p_device_id });
const pass = (mapping_id, scanned_to, device_id) => ({ mapping_id, scanned_to, device_id, result: 'pass', idempotency_key: `${mapping_id}:PASS:${scanned_to.toLowerCase()}` });

test('bootstrap applies once, installs four RPCs, and runtime cannot change schema or ledger', async () => {
  assert.equal(await migrate(owner), false);
  const stats = await runtime.query(`select current_user as role,
    has_schema_privilege(current_user,'public','CREATE') as ddl,
    has_table_privilege(current_user,'public.slotting_migrations','INSERT') as ledger,
    (select count(*)::int from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='public' and p.proname in ('claim_next_item_mapping','claim_item_mapping_by_item','renew_item_mapping_claim','complete_item_mapping')) as rpcs`);
  assert.deepEqual(stats.rows[0], { role, ddl: false, ledger: false, rpcs: 4 });
});

test('claim-next serializes concurrent devices; renew and complete require ownership and full PASS coverage', async () => {
  const [{ id }] = (await call('admin/upsert', [mapping('QUEUE', 'A')])).data;
  const a = 'device-alpha', b = 'device-bravo';
  const claims = await Promise.all([call('pda/claim-next', claim(a)), call('pda/claim-next', claim(b))]);
  assert.deepEqual(claims.map(r => r.status), [200, 200]);
  assert.equal(claims.flatMap(r => r.data).length, 1);
  const [winner, loser] = claims[0].data.length ? [a, b] : [b, a];
  assert.equal((await call('pda/renew', modify(id, loser))).data, false);
  assert.equal((await call('pda/renew', modify(id, winner))).data, true);
  assert.equal((await call('pda/complete', modify(id, winner))).data, false);
  assert.equal((await call('pda/placement', pass(id, 'TO-1', loser))).status, 409);
  assert.equal((await call('pda/placement', pass(id, 'TO-1'))).status, 409);
  assert.equal((await call('pda/placement', pass(id, 'NOT_EXPECTED', winner))).status, 409);
  const payload = pass(id, 'TO-1', winner);
  const [first, retry] = await Promise.all([call('pda/placement', payload), call('pda/placement', payload)]);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data, retry.data);
  assert.deepEqual((await call('pda/progress', { ids: [id] })).data, [{ scanned_to: 'TO-1' }]);
  assert.equal((await call('pda/complete', modify(id, loser))).data, false);
  assert.equal((await call('pda/complete', modify(id, winner))).data, true);
  assert.equal((await call('pda/complete', modify(id, winner))).data, false);
  assert.deepEqual((await call('pda/status?id=' + id)).data, [{ status: 'completed' }]);
  assert.deepEqual((await call('pda/placement', payload)).data, first.data, 'lost ACK after completion');
});

test('claim-by-item is exact/case-insensitive, rejects ambiguity and recovers expired lease', async () => {
  const [a, b] = (await call('admin/upsert', [mapping('ITEM_%', 'AB'), mapping('ITEM_%', 'CD')])).data;
  const req = { ...claim('device-alpha'), p_item_code: ' item_% ' };
  assert.deepEqual((await call('pda/claim-by-item', req)).data, []);
  assert.equal((await call('pda/claim-by-item', { ...req, p_from_location: 'ab' })).data[0].id, a.id);
  assert.equal((await call('pda/lookup?item_code=ITEM_%25')).data.length, 2);
  assert.deepEqual((await call('pda/lookup?item_code=ITEM')).data, []);
  await owner.query("update public.item_mappings set claimed_at=now()-interval '16 minutes' where id=$1", [a.id]);
  assert.equal((await call('pda/placement', pass(a.id, 'TO-1', 'device-alpha'))).status, 409);
  const resumed = await call('pda/claim-by-item', { ...req, p_device_id: 'device-bravo', p_from_location: 'AB' });
  assert.equal(resumed.data[0].id, a.id);
  assert.equal((await call('pda/claim-by-item', req)).data[0].id, b.id);
});

test('integration merge preserves ID/history and resets submitted claims; create-only does not overwrite', async () => {
  const input = mapping('INTEGRATION', 'XY', 'LOC-X');
  const created = await call('integration/mappings', input, bearer);
  assert.equal(created.status, 201);
  const [{ id, created_at }] = created.data;
  assert.equal((await call('integration/mappings', input, bearer)).status, 409);
  assert.equal((await call('pda/placement', pass(id, 'LOC-X'))).status, 200);
  assert.deepEqual((await call(`integration/progress?mapping_id=${id}`, undefined, bearer)).data, [{ scanned_to: 'LOC-X' }]);
  await owner.query("update public.item_mappings set claimed_by='device-fixture', claimed_at=now(),status='completed' where id=$1", [id]);
  const updated_at = '2026-10-27T10:11:12.005Z';
  const merged = await call('integration/upsert', [{ ...mapping('INTEGRATION', 'XY', 'LOC-Y', 9), updated_at, status: 'active', claimed_by: null, claimed_at: null }], bearer);
  assert.equal(merged.status, 200);
  assert.deepEqual(merged.data[0], { ...mapping('INTEGRATION', 'XY', 'LOC-Y', 9), id, created_at, status: 'active', updated_at });
  const lookup = await call('integration/mappings?item_code=INTEGRATION&from_location=XY', undefined, bearer);
  assert.deepEqual(lookup.data, merged.data);
  const dashboard = (await call('admin/mappings?status=active')).data.find(m => m.id === id);
  assert.equal(dashboard.claimed_by, null);
  assert.equal(dashboard.claimed_at, null);
  assert.deepEqual(dashboard.placement_logs, [{ result: 'pass', scanned_to: 'LOC-X' }]);
  assert.equal((await call('admin/status', { ids: [id], status: 'cancelled' })).status, 200);
  assert.equal((await call('admin/delete', { ids: [id] })).status, 200);
  assert.deepEqual((await call(`integration/progress?mapping_id=${id}`, undefined, bearer)).data, []);
  assert.deepEqual((await call('pda/status?id=' + id)).data, []);
});

test('integration refuses TO values with outer whitespace rather than creating jobs the legacy RPC cannot complete', async () => {
  const body = mapping('BAD-TO', 'FROM', ' TO-A ');
  assert.equal((await call('integration/mappings', body, bearer)).status, 400);
  assert.equal((await call('integration/upsert', [body], bearer)).status, 400);
});

test('Supabase REST dry-run is read-only, copy preserves history and identical replay is safe', async () => {
  await owner.query('truncate public.placement_logs, public.item_mappings');
  const id = '46bed26a-4398-41c3-a7b6-aee6f56ac542';
  const when = '2026-10-27T10:11:12.123456+00:00';
  const source = { item_mappings: [{ ...mapping('COPIED', 'FROM'), id, status: 'active', claimed_by: 'device-legacy',
    claimed_at: when, created_at: when, updated_at: when }], placement_logs: [{ id: 'dad50f4a-9c17-4924-8f4f-802ae2b6352f', mapping_id: id,
    item_code: 'COPIED', from_location: 'FROM', scanned_to: 'TO-1', to_display: 'TO-1', result: 'pass',
    idempotency_key: id + ':PASS:to-1', pda_ua: 'legacy', logged_at: when }] };
  const settings = { env: { SUPABASE_URL: 'https://fixture.invalid', SUPABASE_ANON_KEY: password(), DATABASE_URL: url },
    fetcher: async (target, init) => {
      assert.equal(target.origin, 'https://fixture.invalid');
      assert.equal(init.method, 'GET');
      assert.equal(init.headers.Range, '0-499');
      const table = target.pathname.split('/').at(-1);
      return Response.json(source[table], { headers: { 'content-range': '0-0/1' } });
    } };
  assert.deepEqual(await transfer({ ...settings, dryRun: true, openTarget() { assert.fail('dry run tried to connect'); } }), { item_mappings: 1, placement_logs: 1 });
  const first = await transfer(settings);
  assert.match(first.item_mappings.checksum, /^[a-f0-9]{64}$/);
  assert.match(first.placement_logs.checksum, /^[a-f0-9]{64}$/);
  assert.deepEqual(await transfer(settings), first);
  assert.equal((await owner.query('select logged_at::text as stamp from public.placement_logs')).rows[0].stamp.includes('.123456'), true);
  source.placement_logs[0].pda_ua = 'changed';
  await assert.rejects(transfer(settings), /Target verification mismatch for placement_logs/);
  assert.equal((await owner.query('select pda_ua from public.placement_logs')).rows[0].pda_ua, 'legacy');
});

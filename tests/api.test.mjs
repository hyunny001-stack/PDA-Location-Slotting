import assert from 'node:assert/strict';
import { makeHandler } from '../server/http.js';
import test from 'node:test';

const origin = 'https://pda.example.test';
const env = { ADMIN_USERNAME: 'fixture', ADMIN_PASSWORD: 'fixture-password', ADMIN_SESSION_SECRET: 'x'.repeat(32), PDA_INTEGRATION_TOKEN: 'y'.repeat(32) };
const rejectDb = () => { throw new Error('database must not be called'); };
const guard = makeHandler({ env, database: rejectDb });
function request(path, { method = 'GET', body, headers = {} } = {}) {
  return new Request(origin + '/api/' + path, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
}

test('admin reads and writes reject unauthenticated requests', async () => {
  assert.equal((await guard(request('admin/mappings'))).status, 401);
  assert.equal((await guard(request('admin/delete', { method: 'POST', body: {}, headers: { origin } }))).status, 401);
});

test('admin session is signed, secure and rejects cross-origin writes', async () => {
  const response = await guard(request('admin/login', { method: 'POST', body: { id: env.ADMIN_USERNAME, password: env.ADMIN_PASSWORD }, headers: { origin } }));
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  assert.equal((await guard(request('admin/delete', { method: 'POST', body: {}, headers: { origin: 'https://else.example', cookie: cookie.split(';')[0] } }))).status, 403);
  assert.equal((await guard(request('admin/mappings', { headers: { cookie: cookie.split(';')[0] + 'bad' } }))).status, 401);
  const logout = await guard(request('admin/logout', { method: 'POST', headers: { origin, cookie: cookie.split(';')[0] } }));
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
});

test('integration rejects missing and incorrect bearer credentials', async () => {
  for (const headers of [{}, { authorization: 'Bearer incorrect' }]) {
    assert.equal((await guard(request('integration/mappings', { headers }))).status, 401);
    assert.equal((await guard(request('integration/upsert', { method: 'POST', headers, body: [] }))).status, 401);
  }
});

test('PDA API exposes neither delete nor bulk status edits', async () => {
  for (const path of ['pda/delete', 'pda/status-update', 'pda/upsert']) {
    assert.equal((await guard(request(path, { method: 'POST', body: {} }))).status, 404);
  }
  assert.equal((await guard(request('pda/status', { method: 'DELETE' }))).status, 405);
});

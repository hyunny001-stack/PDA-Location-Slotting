import { clearSession, credentialsMatch, hasSession, integrationAllowed, sessionCookie } from './auth.js';
import { database as runtimeDatabase } from './db.js';
import { HttpError, operations } from './operations.js';

const special = ['POST /api/admin/login', 'POST /api/admin/logout', 'GET /api/admin/session'];
const routes = [...special, ...Object.keys(operations)];
const maxBody = 4_000_000;
const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

async function readBody(request) {
  if (request.headers.get('content-type')?.split(';')[0]?.trim() !== 'application/json') throw new HttpError(415, 'JSON_REQUIRED');
  if (!request.body) throw new HttpError(400, 'INVALID_JSON');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let raw = '', size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBody) {
        await reader.cancel();
        throw new HttpError(413, 'PAYLOAD_TOO_LARGE');
      }
      raw += decoder.decode(value, { stream: true });
    }
    const body = JSON.parse(raw + decoder.decode());
    if (!body || typeof body !== 'object') throw new Error();
    return body;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'INVALID_JSON');
  }
}

export function makeHandler({ env = process.env, database = runtimeDatabase } = {}) {
  return async request => {
    const url = new URL(request.url);
    const method = request.method;
    const path = url.pathname;
    const key = `${method} ${path}`;
    try {
      if (!routes.includes(key)) {
        const allowed = routes.filter(r => r.endsWith(` ${path}`)).map(r => r.split(' ')[0]);
        return allowed.length ? json({ error: 'METHOD_NOT_ALLOWED' }, 405, { Allow: allowed.join(', ') }) : json({ error: 'NOT_FOUND' }, 404);
      }
      if (path.startsWith('/api/admin/')) {
        if (method !== 'GET' && request.headers.get('origin') !== url.origin) throw new HttpError(403, 'ORIGIN_REJECTED');
        if (key === 'POST /api/admin/login') {
          const { id, password } = await readBody(request);
          if (typeof id !== 'string' || id.length > 256 || typeof password !== 'string' || password.length > 1024 ||
              !credentialsMatch({ id, password }, env)) throw new HttpError(401, 'UNAUTHORIZED');
          return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(env) });
        }
        if (!hasSession(request, env)) throw new HttpError(401, 'UNAUTHORIZED');
        if (key === 'POST /api/admin/logout') return json({ ok: true }, 200, { 'Set-Cookie': clearSession() });
        if (key === 'GET /api/admin/session') return json({ ok: true });
      }
      if (path.startsWith('/api/integration/') && !integrationAllowed(request, env)) throw new HttpError(401, 'UNAUTHORIZED');
      const body = method === 'POST' ? await readBody(request) : null;
      return json(await operations[key](database(), body, url.searchParams, request),
        key === 'POST /api/integration/mappings' ? 201 : 200);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      if (['22007', '22008', '22P02'].includes(error?.code)) return json({ error: 'INVALID_INPUT' }, 400);
      if (error?.code === '23505') return json({ error: 'CONFLICT' }, 409);
      console.error('Slotting API operation failed', key);
      return json({ error: 'SERVICE_UNAVAILABLE' }, 503);
    }
  };
}

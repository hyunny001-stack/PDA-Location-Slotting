import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const COOKIE = '__Host-slotting_session';
const MAX_AGE = 8 * 60 * 60;
const now = () => Math.floor(Date.now() / 1000);
const digest = text => createHash('sha256').update(text).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));
const sign = (value, secret) => createHmac('sha256', secret).update(value).digest('base64url');
const cookie = (value, age) => `${COOKIE}=${value}; Max-Age=${age}; Path=/; HttpOnly; Secure; SameSite=Strict`;

export function credentialsMatch({ id, password }, env) {
  if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD || (env.ADMIN_SESSION_SECRET?.length ?? 0) < 32) return false;
  const idOK = equal(id, env.ADMIN_USERNAME);
  const passwordOK = equal(password, env.ADMIN_PASSWORD);
  return idOK && passwordOK;
}

export function sessionCookie(env) {
  const value = `v1.${now() + MAX_AGE}`;
  return cookie(`${value}.${sign(value, env.ADMIN_SESSION_SECRET)}`, MAX_AGE);
}

export const clearSession = () => cookie('', 0);

export function hasSession(request, env) {
  if ((env.ADMIN_SESSION_SECRET?.length ?? 0) < 32) return false;
  const entries = (request.headers.get('cookie') ?? '').split(';').map(c => c.trim()).filter(c => c.startsWith(COOKIE + '='));
  if (entries.length !== 1) return false;
  const token = entries[0].slice(COOKIE.length + 1);
  const match = /^(v1\.(\d{10}))\.([\w-]{43})$/.exec(token);
  return Boolean(match && Number(match[2]) > now() && equal(match[3], sign(match[1], env.ADMIN_SESSION_SECRET)));
}

export function integrationAllowed(request, env) {
  const token = env.PDA_INTEGRATION_TOKEN;
  return typeof token === 'string' && token.length >= 32 && equal(request.headers.get('authorization') ?? '', `Bearer ${token}`);
}

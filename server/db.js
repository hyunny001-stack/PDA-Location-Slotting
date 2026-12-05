import pg from 'pg';

// Explicit fields avoid connection-string query overrides and inherited PGOPTIONS.
export function connectionConfig(value) {
  if (!value) throw new Error('Database URL not configured');
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname ||
      !url.username || !/^\/[^/]+$/.test(url.pathname) || url.hash) throw new Error('Invalid database URL');
  for (const [key, val] of url.searchParams) {
    if (url.searchParams.getAll(key).length !== 1 ||
        !(key === 'sslmode' && ['require', 'verify-full', ...(local ? ['disable'] : [])].includes(val) ||
          key === 'channel_binding' && val === 'require')) throw new Error('Unsupported database URL option');
  }
  return {
    host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)), user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password), options: ' ',
    ssl: local && url.searchParams.get('sslmode') === 'disable' ? false : { rejectUnauthorized: true },
    enableChannelBinding: url.searchParams.get('channel_binding') === 'require',
    connectionTimeoutMillis: 4_000,
  };
}

let pool;
export function database() {
  if (!pool) {
    pool = new pg.Pool({ ...connectionConfig(process.env.DATABASE_URL), max: 4, idleTimeoutMillis: 10_000 });
    pool.on('error', () => console.error('Idle database connection failed'));
  }
  return pool;
}

export async function transaction(pool, action) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) { broken = rollbackError; }
    throw error;
  } finally {
    client.release(broken);
  }
}

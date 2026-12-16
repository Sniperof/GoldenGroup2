import pg from 'pg';
import { DATABASE_URL } from './config/env.js';
import { auditSettingValues, getAuditContext } from './auditContext.js';

const { Pool } = pg;

// PostgreSQL DATE has no time and no zone. By default node-postgres turns it
// into a JS Date at LOCAL midnight, which JSON then writes in UTC: in Damascus
// (UTC+3) '2018-04-15' left the API as '2018-04-14T21:00:00.000Z', forms took
// the first 10 characters, and every save moved the date one day back (seen on
// employee birth/hire dates). Keep DATE as its own 'YYYY-MM-DD' text.
// Timestamps (timestamp/timestamptz) are unaffected.
const PG_DATE_OID = 1082;
pg.types.setTypeParser(PG_DATE_OID, (value: string) => value);

// JIT off for every app connection (2026-12-09). The planning task-scope query
// (getPlanningWorkScope) is estimated at ~17k rows when it returns ~80, so its
// cost passes jit_optimize_above_cost and PostgreSQL spends ~60 s compiling
// 1,300+ functions for a query that executes in ~3 s (measured on staging:
// 58.5 s → 3.4 s). This app runs short OLTP queries that never pay JIT back.
// Any PGOPTIONS from the environment is kept and jit=off is added after it.
const pool = new Pool({
  connectionString: DATABASE_URL,
  options: [process.env.PGOPTIONS, '-c jit=off'].filter(Boolean).join(' '),
});

// ── Audit context on every connection (migration 475) ───────────────────────
// The task activity triggers read app.actor_id / app.actor_role / ... from the
// session. Settings are session-level (not SET LOCAL) because many writes run
// as single autocommit pool.query calls; every checkout therefore re-applies
// the caller's values (empty outside a request), and the last applied values
// are cached on the client so the extra round trip only happens on change.
// The context is captured when connect() is called, not when the pool hands
// the client over, since a queued checkout resumes in the releaser's context.

type AuditedClient = pg.PoolClient & { __auditSettingsKey?: string };
type ConnectCallback = (err: Error | undefined, client?: pg.PoolClient, done?: (release?: any) => void) => void;

const rawConnect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;

async function applyAuditSettings(client: AuditedClient, values: string[]): Promise<void> {
  const key = values.join('\u0000');
  if (client.__auditSettingsKey === key) return;
  await client.query(
    `SELECT set_config('app.actor_id', $1, false),
            set_config('app.actor_role', $2, false),
            set_config('app.change_context', $3, false),
            set_config('app.reference_id', $4, false),
            set_config('app.change_reason', $5, false),
            set_config('app.visit_task_id', $6, false)`,
    values,
  );
  client.__auditSettingsKey = key;
}

async function connectWithAudit(): Promise<pg.PoolClient> {
  const values = auditSettingValues(getAuditContext());
  const client = (await rawConnect()) as AuditedClient;
  try {
    await applyAuditSettings(client, values);
  } catch (err) {
    client.__auditSettingsKey = undefined;
    client.release(err as Error);
    throw err;
  }
  return client;
}

(pool as any).connect = function connect(callback?: ConnectCallback) {
  const pending = connectWithAudit();
  if (!callback) return pending;
  pending.then(
    (client) => callback(undefined, client, client.release),
    (err) => callback(err),
  );
  return undefined;
};

export default pool;

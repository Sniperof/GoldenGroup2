// One-off correction (2026-12-29): customers registered at a branch whose coverage
// does not hold their area (Saqilbiyah and Salhab at Homs instead of Tartus).
//
// The system has no transfer operation yet. This follows the principles approved in
// docs/constitution/domains/clients.md (BR-5): the past stays where it happened, the
// future follows the customer. Moved: the registration branch, the service branch of
// the live devices that stand inside the new branch's coverage, and the waiting tasks
// of those devices. Never touched: the signing branch of a contract, the ledger,
// visits, closed tasks, cancelled devices, and devices standing elsewhere.
//
// The customers come from a private JSON file (--file): { "from", "to", "clients": [ids], "areaFromDevice": [ids] }.
// areaFromDevice: customers with no area at all; they take the area of their live device
// (and its governorate), only when all their live devices stand in the same area.
// Dry run by default, in a read-only session. --apply runs in one transaction and
// writes a journal of old values; --undo <journal> puts back every row that still
// holds the value this script wrote.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import type { PoolClient } from 'pg';
import pool from '../packages/api/db.js';

type Db = Pick<PoolClient, 'query'>;
export interface Change {
  table: 'clients' | 'contracts' | 'installed_devices' | 'open_tasks';
  column: 'branch_id' | 'service_branch_id' | 'neighborhood' | 'governorate';
  id: number; clientId: number; from: number | null; to: number;
}
export interface ClientPlan {
  clientId: number; name: string; area: string | null; problems: string[]; staying: string[]; changes: Change[];
}

const WAITING = ['open', 'needs_follow_up'];
const DONE = ['completed', 'cancelled', 'closed'];

/** Coverage is decided by the nearest covered ancestor, so a town given to one branch
 *  is not claimed by another branch that covers only its wider region. */
async function isCovered(db: Db, geo: number | null, branchId: number): Promise<boolean> {
  if (geo == null) return false;
  const { rows } = await db.query(
    `WITH RECURSIVE up AS (
       SELECT id, parent_id, 0 AS depth FROM geo_units WHERE id = $1
       UNION ALL SELECT g.id, g.parent_id, up.depth + 1 FROM geo_units g JOIN up ON g.id = up.parent_id WHERE up.depth < 12)
     SELECT b.branch_id FROM up JOIN branch_geo_coverage b ON b.geo_unit_id = up.id
      WHERE up.depth = (SELECT MIN(u.depth) FROM up u JOIN branch_geo_coverage n ON n.geo_unit_id = u.id)`, [geo]);
  return rows.some(r => Number(r.branch_id) === branchId);
}

/** The one area all live devices of a customer stand in, with its top-level governorate. */
async function areaOfLiveDevices(db: Db, clientId: number): Promise<{ id: number; name: string; governorate: number } | null> {
  const { rows } = await db.query(
    `SELECT DISTINCT installation_geo_unit_id AS geo FROM installed_devices
      WHERE customer_id = $1 AND status NOT IN ('contract_cancelled')`, [clientId]);
  if (rows.length !== 1 || rows[0].geo == null) return null;
  const { rows: up } = await db.query(
    `WITH RECURSIVE up AS (
       SELECT id, name, parent_id, 0 AS depth FROM geo_units WHERE id = $1
       UNION ALL SELECT g.id, g.name, g.parent_id, up.depth + 1 FROM geo_units g JOIN up ON g.id = up.parent_id WHERE up.depth < 12)
     SELECT id, name FROM up ORDER BY depth`, [rows[0].geo]);
  if (up.length < 2) return null;
  return { id: Number(up[0].id), name: up[0].name, governorate: Number(up[up.length - 1].id) };
}

export async function planClient(db: Db, clientId: number, from: number, to: number, areaFromDevice = false): Promise<ClientPlan> {
  const { rows: [client] } = await db.query(
    `SELECT c.name, c.branch_id, c.neighborhood, c.governorate, c.deleted_at, g.name AS area
       FROM clients c LEFT JOIN geo_units g ON g.id = c.neighborhood WHERE c.id = $1`, [clientId]);
  const plan: ClientPlan = { clientId, name: client?.name ?? '', area: client?.area ?? null, problems: [], staying: [], changes: [] };
  if (!client || client.deleted_at) { plan.problems.push('client not found'); return plan; }
  if (Number(client.branch_id) !== from) plan.problems.push(`registered at branch ${client.branch_id}, not ${from}`);
  const found = areaFromDevice ? await areaOfLiveDevices(db, clientId) : null;
  if (areaFromDevice && (client.neighborhood != null || client.governorate != null)) plan.problems.push('already has an area');
  if (!await isCovered(db, found?.id ?? client.neighborhood, to)) plan.problems.push('area missing or outside the new branch coverage');
  const change = (table: Change['table'], column: Change['column'], id: number, old: number | null, value = to) => {
    plan.changes.push({ table, column, id: Number(id), clientId, from: old == null ? null : Number(old), to: value });
  };
  change('clients', 'branch_id', clientId, client.branch_id);
  if (found) {
    plan.area = found.name;
    change('clients', 'neighborhood', clientId, client.neighborhood, found.id);
    change('clients', 'governorate', clientId, client.governorate, found.governorate);
  }

  const { rows: visits } = await db.query(
    `SELECT id, status FROM field_visits WHERE client_id = $1 AND status IN ('scheduled', 'in_progress', 'ended')`, [clientId]);
  for (const v of visits) plan.problems.push(`visit ${v.id} is ${v.status}`);
  const { rows: owners } = await db.query('SELECT hr_user_id FROM client_assignments WHERE client_id = $1', [clientId]);
  if (owners.length) plan.problems.push('has personal owners');
  const { rows: targets } = await db.query(
    `SELECT id FROM contact_targets
      WHERE target_type = 'client' AND target_id = $1 AND branch_id = $2 AND status <> 'closed'`, [clientId, from]);
  for (const t of targets) plan.problems.push(`in an open call list of the old branch (${t.id})`);

  const { rows: devices } = await db.query(
    `SELECT d.id, d.status, d.branch_id, d.serial_number, d.installation_geo_unit_id AS geo, d.contract_id,
            c.service_branch_id, COALESCE(c.service_branch_id, c.branch_id, d.branch_id) AS serving
       FROM installed_devices d LEFT JOIN contracts c ON c.id = d.contract_id
      WHERE d.customer_id = $1 ORDER BY d.id`, [clientId]);
  const stays = new Set<number>();
  for (const d of devices) {
    if (Number(d.serving) !== from) continue;
    let reason: string | null = null;
    if (d.status === 'contract_cancelled') reason = 'cancelled';
    else if (!await isCovered(db, d.geo, to)) reason = 'stands outside the new coverage';
    if (reason) {
      plan.staying.push(`device ${d.id} (${d.serial_number}): ${reason}`);
      stays.add(Number(d.id));
      continue;
    }
    if (d.contract_id != null) change('contracts', 'service_branch_id', d.contract_id, d.service_branch_id);
    if (Number(d.branch_id) !== to) change('installed_devices', 'branch_id', d.id, d.branch_id);
  }

  const { rows: tasks } = await db.query(
    `SELECT id, status, branch_id, service_branch_id, device_id FROM open_tasks
      WHERE client_id = $1 AND NOT (status = ANY($2::varchar[])) AND (branch_id = $3 OR service_branch_id = $3)
      ORDER BY id`, [clientId, DONE, from]);
  for (const t of tasks) {
    if (t.device_id != null && stays.has(Number(t.device_id))) { plan.staying.push(`task ${t.id}: stays with its device`); continue; }
    if (!WAITING.includes(t.status)) { plan.problems.push(`task ${t.id} is ${t.status}`); continue; }
    if (Number(t.branch_id) === from) change('open_tasks', 'branch_id', t.id, t.branch_id);
    if (Number(t.service_branch_id) === from) change('open_tasks', 'service_branch_id', t.id, t.service_branch_id);
  }
  return plan;
}

/** Writes one change, only while the row still holds the expected value. */
export async function writeChange(db: Db, c: Change, direction: 'apply' | 'undo'): Promise<boolean> {
  const [before, after] = direction === 'apply' ? [c.from, c.to] : [c.to, c.from];
  const { rowCount } = await db.query(
    `UPDATE ${c.table} SET ${c.column} = $1 WHERE id = $2 AND ${c.column} IS NOT DISTINCT FROM $3::int`, [after, c.id, before]);
  return rowCount === 1;
}

async function inTransaction<T>(mode: 'BEGIN' | 'BEGIN READ ONLY', work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query(mode);
    await db.query(`SET LOCAL lock_timeout = '5s'`);
    await db.query(`SET LOCAL idle_in_transaction_session_timeout = '30s'`);
    const out = await work(db);
    await db.query('COMMIT');
    return out;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    db.release();
  }
}

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] ?? '' : null;
};
const setReason = (db: Db, reason: string) => db.query(
  `SELECT set_config('app.change_context', 'branch_transfer', true), set_config('app.change_reason', $1, true)`, [reason]);

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const undo = arg('--undo');
  const { rows: [target] } = await pool.query('SELECT current_database() AS db');
  if ((apply || undo) && arg('--confirm-db') !== target.db) throw new Error(`writing needs --confirm-db ${target.db}`);

  if (undo) {
    const { changes } = JSON.parse(fs.readFileSync(undo, 'utf8')) as { changes: Change[] };
    const skipped = await inTransaction('BEGIN', async (db) => {
      await setReason(db, 'تراجع عن نقل الفرع');
      const out: Change[] = [];
      for (const c of [...changes].reverse()) if (!await writeChange(db, c, 'undo')) out.push(c);
      return out;
    });
    console.log('UNDO', target.db, { changes: changes.length, skipped });
    return;
  }

  const file = arg('--file');
  if (!file) throw new Error('--file <clients.json> is required');
  const input = JSON.parse(fs.readFileSync(file, 'utf8')) as { from: number; to: number; clients: number[]; areaFromDevice?: number[] };
  const strangers = (input.areaFromDevice ?? []).filter(id => !input.clients.includes(id));
  if (strangers.length) throw new Error(`areaFromDevice names customers outside the list: ${strangers.join(', ')}`);
  const review = async (db: Db) => {
    const out: ClientPlan[] = [];
    for (const id of input.clients) out.push(await planClient(db, id, input.from, input.to, input.areaFromDevice?.includes(id)));
    return out;
  };
  const plans = await inTransaction('BEGIN READ ONLY', review);
  const count = (table: Change['table']) => plans.flatMap(p => p.changes).filter(c => c.table === table).length;
  const bad = plans.filter(p => p.problems.length);
  console.log(`${apply ? 'APPLY' : 'DRY RUN, nothing is written'} on ${target.db}`, {
    clients: plans.length, clientValues: count('clients'), contracts: count('contracts'), devices: count('installed_devices'),
    tasks: count('open_tasks'), withProblems: bad.length,
  });
  for (const p of plans) if (p.problems.length || p.staying.length) console.log(p.clientId, { problems: p.problems, staying: p.staying });
  const out = arg('--out');
  if (out) fs.writeFileSync(out, JSON.stringify(plans, null, 1));
  if (!apply) return;
  if (bad.length) throw new Error('nothing was written: fix or remove the customers with problems first');

  const journal = arg('--journal');
  if (!journal) throw new Error('--apply needs --journal <new file>');
  const fd = fs.openSync(path.resolve(journal), 'wx');
  const written = await inTransaction('BEGIN', async (db) => {
    await db.query('SELECT 1 FROM clients WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE', [input.clients]);
    await db.query('SELECT 1 FROM open_tasks WHERE client_id = ANY($1::int[]) ORDER BY id FOR UPDATE', [input.clients]);
    const again = await review(db);
    if (again.some(p => p.problems.length)) throw new Error('the data changed since the review');
    await setReason(db, 'منطقة الزبون تابعة للفرع الجديد');
    const changes = again.flatMap(p => p.changes);
    for (const c of changes) if (!await writeChange(db, c, 'apply')) throw new Error(`${c.table} ${c.id} changed meanwhile`);
    // Written before the commit, so a committed run always has its journal.
    fs.writeSync(fd, JSON.stringify({ db: target.db, at: new Date().toISOString(), changes }, null, 1));
    return changes.length;
  });
  fs.closeSync(fd);
  console.log('RESULT', { changes: written });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error((err as Error).message); process.exitCode = 1; }).finally(() => pool.end());
}

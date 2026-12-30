import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildClientSnapshot, taskCardDeviceSql, visitCardDeviceSql } from './clientSnapshot.js';
import { outgoingNetworkSql } from './outgoingNetwork.js';
import { contactTaskSql, contactTasksSql } from '../services/contactTabScope.js';

test('card exposes counts and debt flag, no ledger, contract or raw contact metadata', async () => {
  const calls: string[] = [];
  const db = { async query(sql: string) {
    calls.push(sql);
    return { rows: [sql.includes('financial_movements')
      ? { deviceCount: 2, referralCount: 1, hasDebt: true, ownerLabel: 'Damascus', waterSource: 'well', amount: 98765 }
      : { name: 'Test', branch_name: 'Damascus', rating: 'NotCommitted', contractNumber: 'private',
        contacts: [{number:'100', secret:'private'}, {number:'200'}],
        referrers: [{referrerName:'Test A', channel:'App'}, {name:'Test B', sourceChannel:'Campaign'}] }] };
  }};
  const result = await buildClientSnapshot(db, 42, true);
  assert.ok(result);
  assert.equal(result.deviceCount, 2);
  assert.equal(result.referralCount, 1);
  assert.equal(result.hasDebt, true);
  assert.equal(result.committed, 'NotCommitted');
  assert.equal(result.contacts.length, 2);
  assert.deepEqual(result.referrers.map(r => r.source), ['App', 'Campaign']);
  assert.doesNotMatch(JSON.stringify(result), /private|98765/);
  assert.ok(calls[1].includes(outgoingNetworkSql));
  assert.equal(calls.length, 2);
});

test('client list and profile never inherit a device or contract branch', () => {
  const route = readFileSync(new URL('../routes/clients.ts', import.meta.url), 'utf8');
  const predicate = route.slice(route.indexOf('function clientVisibleInBranchesCondition'), route.indexOf('function appendClientScopeConditions'));
  assert.match(predicate, /c\.branch_id = ANY/);
  assert.doesNotMatch(predicate, /installed_devices|contracts|OR EXISTS/);
  assert.doesNotMatch(route, /hasClientDeviceOrContractInBranches|canReadViaRelatedBranch/);
  const detail = route.slice(route.indexOf("router.get('/:id',"), route.indexOf('res.json(mapClientRow(rows[0]))', route.indexOf("router.get('/:id',")));
  assert.match(detail, /if \(!access\.allowed\) return forbidClientAccess/);
});

test('service cards require the linked device, its current owner and its service branch', async () => {
  const sqlite = 'node:sqlite';
  const { DatabaseSync } = await import(sqlite);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE installed_devices(id, customer_id, branch_id);
      CREATE TABLE open_tasks(id, client_id, branch_id, device_id);
      CREATE TABLE field_visits(id, client_id, branch_id);
      CREATE TABLE visit_tasks(field_visit_id, source_open_task_id, device_id);
      INSERT INTO installed_devices VALUES(11,1,2),(12,1,2),(13,1,3);
      INSERT INTO open_tasks VALUES(7,1,2,11);
      INSERT INTO field_visits VALUES(8,1,2),(9,1,2);
      INSERT INTO visit_tasks VALUES(8,7,NULL),(9,NULL,11);
    `);
    const match = (sql: string, id: number) => !!db.prepare(sql).get({$1:id,$2:1,$3:2});
    const cards = () => [match(taskCardDeviceSql, 7), match(visitCardDeviceSql, 8), match(visitCardDeviceSql, 9)];
    assert.deepEqual(cards(), [true, true, true]);
    db.exec('UPDATE installed_devices SET branch_id=3 WHERE id=11');
    assert.deepEqual(cards(), [false, false, false]);
    db.exec('UPDATE installed_devices SET branch_id=2,customer_id=99 WHERE id=11');
    assert.deepEqual(cards(), [false, false, false]);
    db.exec('UPDATE visit_tasks SET device_id=12 WHERE field_visit_id=8');
    assert.equal(match(visitCardDeviceSql, 8), false);
    db.exec('UPDATE open_tasks SET device_id=12,client_id=99 WHERE id=7');
    assert.deepEqual(cards(), [false, false, false]);
  } finally { db.close(); }
});
test('service list checks assignment, team, date, exact device and customer before loading a card', () => {
  const route = readFileSync(new URL('../routes/telemarketing.ts',import.meta.url), 'utf8');
  const scope = contactTaskSql + route.slice(route.indexOf('// Revalidate the exact task'),route.indexOf('const snapshot = await buildClientSnapshot'));
  for (const predicate of ["taskList.status === 'closed'", "ot.status IN ('assigned', 'in_scheduling', 'scheduled', 'needs_follow_up')", 'ot.assigned_team_key = $4',
    'ot.assigned_for_date = $5::date','d.customer_id = ot.client_id','d.branch_id = ot.branch_id',
    'item.open_task_id, item.entity_id, taskList.branch_id', 'if (!current[0])']) assert.ok(scope.includes(predicate), predicate);
});

test('the card accepts the exact state written when the list claims a task', () => {
  const route = readFileSync(new URL('../routes/telemarketing.ts', import.meta.url), 'utf8');
  const claimed = route.match(/UPDATE open_tasks ot\s+SET status = '([^']+)'\s*,\s*updated_at = NOW\(\)\s+FROM clients c/);
  assert.equal(claimed?.[1], 'in_scheduling');
  const guard = contactTaskSql;
  const states = guard.match(/ot\.status IN \(([^)]+)\)/)?.[1].split(',').map(s => s.trim());
  assert.deepEqual(states, ["'assigned'", "'"+claimed?.[1]+"'", "'scheduled'", "'needs_follow_up'"]);
});

test('saved cards stay readable after booking, refusal or day close, never after withdrawal or a same-day transfer', async () => {
  // Exercise the route predicate in memory. Only the PostgreSQL casts are dialect-specific.
  const sqlite = 'node:sqlite';
  const { DatabaseSync } = await import(sqlite);
  const db = new DatabaseSync(':memory:');
  try {
    const sql = contactTaskSql.replace(/::(date|boolean|bigint)/g, '');
    db.exec(`
      CREATE TABLE open_tasks(id,client_id,branch_id,status,assigned_team_key,assigned_for_date,task_type,device_id);
      CREATE TABLE installed_devices(id,customer_id,branch_id);
      CREATE TABLE contact_targets(id,target_type,target_id,branch_id,team_key,date,status,closing_reason,latest_visit_id,closed_at);
      CREATE TABLE contact_target_open_tasks(contact_target_id,open_task_id,team_key,branch_id,date,link_status);
      CREATE TABLE task_activity_log(task_id,event_type,reason,created_at,old_value);
      INSERT INTO installed_devices VALUES(11,1,1),(12,1,2);
      INSERT INTO open_tasks VALUES(7,1,2,'in_scheduling','T','day','device_demo',12);
      INSERT INTO contact_targets VALUES(9,'client',1,2,'T','day','queued',NULL,NULL,123);
      INSERT INTO contact_target_open_tasks VALUES(9,7,'T',2,'day','queued');
    `);
    db.exec(`
      ALTER TABLE open_tasks ADD COLUMN reason;
      ALTER TABLE open_tasks ADD COLUMN priority;
      CREATE TABLE telemarketing_task_lists(id,team_key,date);
      CREATE TABLE telemarketing_task_list_items(id,task_list_id,entity_id,entity_type,open_task_id,contact_target_id);
      INSERT INTO telemarketing_task_lists VALUES('L','T','day');
      INSERT INTO telemarketing_task_list_items VALUES('I','L',1,'client',7,9),('J','L',1,'client',8,10);
      INSERT INTO open_tasks VALUES(8,1,2,'assigned','T','day','device_demo',12,NULL,NULL);
      INSERT INTO contact_target_open_tasks VALUES(10,8,'T',2,'day','queued');
    `);
    // PostgreSQL stores list dates as varchar and assignment/link dates as date.
    assert.match(contactTasksSql, /ot\.assigned_for_date = tl\.date::date/);
    assert.match(contactTasksSql, /link\.date = tl\.date::date/);
    const tasks = db.prepare(contactTasksSql.replace(/::(date|boolean|bigint)/g, ''));
    const ids = () => tasks.all({$1:'L',$2:1,$3:2,$4:0,$5:9,$6:'I'}).map((row: any) => row.id);
    assert.deepEqual(ids(), [7]);
    db.exec("UPDATE open_tasks SET assigned_team_key='other' WHERE id=7");
    assert.deepEqual(ids(), []);
    db.exec("UPDATE open_tasks SET assigned_team_key='T',device_id=11 WHERE id=7");
    assert.deepEqual(ids(), []);
    db.exec("UPDATE open_tasks SET device_id=12,status='cancelled' WHERE id=7");
    assert.deepEqual(ids(), []);
    db.exec("UPDATE open_tasks SET status='in_scheduling' WHERE id=7");
    const stmt = db.prepare(sql);
    const allowed = (closed = 0) => !!stmt.get({$1:7,$2:1,$3:2,$4:'T',$5:'day',$6:1,$7:0,$8:9,$9:closed});
    assert.ok(allowed());
    // Report 5: a follow-up recorded from the list keeps the card and its tasks readable.
    db.exec("UPDATE open_tasks SET status='needs_follow_up' WHERE id=7");
    assert.ok(allowed());
    assert.deepEqual(ids(), [7]);
    db.exec("UPDATE open_tasks SET assigned_team_key='other' WHERE id=7");
    assert.ok(!allowed());
    assert.deepEqual(ids(), []);
    // Day close skips these tasks and writes no log row; the saved list still opens them.
    db.exec("UPDATE contact_targets SET status='closed',closing_reason='plan_ended_manual' WHERE id=9; UPDATE contact_target_open_tasks SET link_status='closed' WHERE contact_target_id=9");
    for (const status of ['needs_follow_up', 'completed', 'cancelled']) {
      db.exec(`UPDATE open_tasks SET status='${status}',assigned_team_key='T',assigned_for_date='day' WHERE id=7`);
      assert.ok(allowed(1), status);
      db.exec("UPDATE open_tasks SET assigned_team_key=NULL,assigned_for_date=NULL WHERE id=7");
      assert.ok(!allowed(1), `${status} withdrawn`);
      db.exec("UPDATE open_tasks SET assigned_team_key='other',assigned_for_date='day' WHERE id=7");
      assert.ok(!allowed(1), `${status} moved to another team`);
    }
    db.exec("UPDATE open_tasks SET status='in_scheduling',assigned_team_key='T',assigned_for_date='day' WHERE id=7; UPDATE contact_targets SET status='queued',closing_reason=NULL WHERE id=9; UPDATE contact_target_open_tasks SET link_status='queued' WHERE contact_target_id=9");
    assert.ok(allowed());
    db.exec("UPDATE open_tasks SET status='scheduled'; UPDATE contact_targets SET status='closed',closing_reason='booked',latest_visit_id=8");
    assert.ok(allowed());
    assert.ok(allowed(1));
    db.exec("UPDATE open_tasks SET assigned_team_key='other'");
    assert.ok(!allowed());
    db.exec("UPDATE open_tasks SET status='open',assigned_team_key=NULL,assigned_for_date=NULL; UPDATE contact_target_open_tasks SET link_status='closed'; UPDATE contact_targets SET closing_reason='all_tasks_refused',latest_visit_id=NULL");
    assert.ok(allowed());
    db.exec("UPDATE contact_targets SET closing_reason='manual_supervisor'");
    assert.ok(!allowed(1));
    db.exec("UPDATE contact_targets SET closing_reason='plan_ended_manual'");
    assert.ok(!allowed(1));
    db.exec("INSERT INTO task_activity_log VALUES(7,'status_change','plan_ended_manual',123,'in_scheduling')");
    assert.ok(allowed(1));
    db.exec("UPDATE open_tasks SET device_id=11");
    assert.ok(!allowed(1));
    db.exec("UPDATE open_tasks SET device_id=12; UPDATE contact_target_open_tasks SET team_key='other'");
    assert.ok(!allowed(1));
  } finally { db.close(); }
});

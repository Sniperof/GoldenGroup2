import assert from 'node:assert/strict';
import test from 'node:test';
import pool from '../db.js';
import { FollowUpDateError, parseFollowUpDate, setFollowUpDate } from './followUpDate.js';

test('only a real day is accepted', () => {
  assert.equal(parseFollowUpDate('2099-01-31'), '2099-01-31');
  for (const bad of ['', null, '2099-02-30', '31-01-2099', '2099-01-31T10:00']) {
    assert.throws(() => parseFollowUpDate(bad), FollowUpDateError);
  }
});

// Runs on the dev database inside one transaction that is always rolled back.
test('the follow-up date is set, changed and logged on follow-up tasks only', async (t) => {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { rows: [subject] } = await db.query(
      `SELECT c.id, c.branch_id, (SELECT id FROM hr_users ORDER BY id LIMIT 1) AS user_id FROM clients c
        WHERE c.branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM open_tasks ot WHERE ot.client_id = c.id)
        ORDER BY c.id LIMIT 1`,
    );
    if (!subject?.user_id) return t.skip('No client available for a fixture');
    const { rows: [task] } = await db.query(
      `INSERT INTO open_tasks (client_id, branch_id, task_type, task_family, reason, status, source, due_date)
       VALUES ($1, $2, 'device_demo', 'marketing', 'new_lead', 'needs_follow_up', 'system', '2020-01-01') RETURNING id`,
      [subject.id, subject.branch_id],
    );
    const actor = { userId: Number(subject.user_id), role: 'test' };
    const set = (date: string, canEdit = true) => setFollowUpDate(db, task.id, date, actor, () => canEdit);
    const status = (code: number) => (err: any) => err instanceof FollowUpDateError && err.status === code;

    await assert.rejects(set('2099-01-01', false), status(403));
    await assert.rejects(set('2020-01-01'), status(400));

    await set('2099-01-01');
    await db.query("UPDATE open_tasks SET expected_time = '10:30' WHERE id = $1", [task.id]);
    await set('2099-02-02');
    await set('2099-02-02');

    const { rows: [after] } = await db.query(
      'SELECT expected_date::text, expected_time, due_date::text, status FROM open_tasks WHERE id = $1', [task.id]);
    assert.deepEqual({ ...after }, {
      expected_date: '2099-02-02', expected_time: null, due_date: '2020-01-01', status: 'needs_follow_up',
    });
    const { rows: log } = await db.query(
      `SELECT old_value, new_value, performed_by, context FROM task_activity_log
        WHERE task_id = $1 AND event_type = 'rescheduled' ORDER BY id`, [task.id]);
    assert.deepEqual(log.map((r) => [r.old_value, r.new_value, Number(r.performed_by), r.context]), [
      [null, '2099-01-01', actor.userId, 'follow_up_date'],
      ['2099-01-01 10:30', '2099-02-02', actor.userId, 'follow_up_date'],
    ]);

    await db.query("UPDATE open_tasks SET status = 'open' WHERE id = $1", [task.id]);
    await assert.rejects(set('2099-03-03'), status(409));
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});

test.after(() => pool.end());

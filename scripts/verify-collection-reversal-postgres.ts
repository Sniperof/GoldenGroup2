import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg, { type PoolClient } from 'pg';
import { DATABASE_URL } from '../packages/api/config/env.js';
import appPool from '../packages/api/db.js';
import { runWithChangeContext } from '../packages/api/auditContext.js';
import { applyCustomerSelfActivationResult, applyDeviceActivationResult, applyDeviceInstallationResult } from '../packages/api/services/visitTaskResultReflection.js';
import {
  applyDeviceCheckupResult, applyDeviceDisconnectionResult, applyDeviceRetrievalResult, applyDeviceReturnResult, applyDeviceTransferResult,
} from '../packages/api/services/visitTaskResultReflection.js';
import { reverseVisitDeviceActivation } from '../packages/api/services/installationActivationReversal.js';
import { applyDeviceDeliveryResult, applyGiftDeliveryResult, applyInstallmentCollectionResult, applyOfficeDeviceDeliveryResult, applyOfficeGiftDeliveryResult, applyOfficeInstallmentCollectionResult } from '../packages/api/services/visitTaskResultReflection.js';
import { reverseOfficeGiftDelivery } from '../packages/api/services/giftDeliveryReversal.js';
import { applyGoldenWarrantyCardDeliveryResult, applyOfficeGoldenWarrantyCardDeliveryResult } from '../packages/api/services/visitTaskResultReflection.js';
import { reverseOfficeGoldenCardDelivery } from '../packages/api/services/goldenCardDeliveryReversal.js';
import { applyOfficeGoldenWarrantyOfferResult } from '../packages/api/services/visitTaskResultReflection.js';
import { reverseOfficeGoldenOffer } from '../packages/api/services/goldenOfferReversal.js';
import { applyOfficeDeviceDemoResult } from '../packages/api/services/visitTaskResultReflection.js';
import { reverseOfficeDeviceDemo } from '../packages/api/services/deviceDemoReversal.js';
import { reverseOfficeDeviceDelivery } from '../packages/api/services/deliveryReversal.js';
import type { InstallmentCollectionResultBody } from '../packages/api/services/visitTaskResultReflection.js';
import { reverseInstallmentCollection, reverseOfficeInstallmentCollection } from '../packages/api/services/collectionReversal.js';
import { loadOfficeCollectionPlanningNotices } from '../packages/api/services/officeCollectionPlanningNotices.js';
import { verifyOfficeCollectionHttp } from './verify-office-collection-http.js';
import { verifyVisitEditHttp } from './verify-visit-edit-http.js';
import { verifyMaintenanceEditHttp } from './verify-maintenance-edit-http.js';
import { finishVisitEditSession, loadRevertChain, revertVisitTaskResult } from '../packages/api/services/visitResultRevert.js';
import { correctTaskResult, describeResultCorrection } from '../packages/api/services/resultCorrection.js';

const url = new URL(DATABASE_URL);
const name = process.env.TASK_RESULT_VERIFY_DB ?? '';
if (!['localhost', '127.0.0.1'].includes(url.hostname) || !/^golden_crm_result_verify_[a-f0-9]{8}$/.test(name)
    || url.pathname !== `/${name}`) {
  throw new Error('Run through verify-task-result-migration-clone.ts on a local schema clone');
}
const pool = new pg.Pool({ connectionString: url.toString() });
const db = await pool.connect();

async function id(sql: string, params: unknown[] = []) {
  const { rows } = await db.query(sql, params);
  return Number(rows[0].id);
}

async function expectConflict(action: () => Promise<unknown>, message?: RegExp) {
  await db.query('SAVEPOINT expected_conflict');
  try {
    await assert.rejects(action, error => {
      assert.equal((error as { status?: number }).status, 409);
      if (message) assert.match((error as Error).message, message);
      return true;
    });
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT expected_conflict');
    await db.query('RELEASE SAVEPOINT expected_conflict');
  }
}

async function waitsForTransaction(pid: number) {
  for (let check = 0; check < 40; check += 1) {
    const { rows: [row] } = await db.query(
      'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [pid],
    );
    if (row.blocked) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

async function raceWithDuplicate<T>(action: (connection: PoolClient) => Promise<T>, message: RegExp) {
  const concurrent = await pool.connect();
  try {
    await concurrent.query('BEGIN');
    await concurrent.query("SET LOCAL lock_timeout = '5s'");
    const { rows: [{ pid }] } = await concurrent.query('SELECT pg_backend_pid() AS pid');
    const operation = await action(db);
    const duplicate = action(concurrent).then(
      () => ({ succeeded: true as const }),
      error => ({ succeeded: false as const, error }),
    );
    const blocked = await waitsForTransaction(pid);
    await db.query('COMMIT');
    const outcome = await duplicate;
    assert.ok(blocked, 'second PostgreSQL session waited for the first transaction');
    assert.equal(outcome.succeeded, false);
    assert.equal(outcome.error.status, 409);
    assert.match(outcome.error.message, message);
    await db.query('BEGIN');
    return operation;
  } finally {
    await concurrent.query('ROLLBACK').finally(() => concurrent.release());
  }
}

try {
  await db.query('BEGIN');
  const { rows: [schema] } = await db.query(`SELECT
    EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
      AND table_name = 'visit_task_results' AND column_name = 'open_task_id') AS has_channels,
    to_regclass('public.task_result_effects') IS NOT NULL AS has_effects,
    to_regclass('public.uq_warranty_payment_reversal') IS NOT NULL AS has_warranty_links`);
  if (!schema.has_channels) await db.query(readFileSync('migrations/508_task_result_execution_channels.sql', 'utf8'));
  if (!schema.has_effects) await db.query(readFileSync('migrations/509_task_result_effects.sql', 'utf8'));
  if (!schema.has_warranty_links) await db.query(readFileSync('migrations/510_warranty_collection_result_links.sql', 'utf8'));
  await db.query(readFileSync('migrations/511_office_collection_permission.sql', 'utf8'));
  const { rows: [officePermission] } = await db.query(`SELECT allowed_scopes,
      (SELECT count(*)::int FROM role_permission_grants WHERE permission_id = p.id) AS grants
     FROM permissions p WHERE key = 'collections.record_office'`);
  assert.deepEqual(officePermission, { allowed_scopes: ['BRANCH'], grants: 0 });
  // Seed synthetic data on the schema-only clone. Business writes below run
  // with all regular triggers and FK checks enabled.
  await db.query('SET LOCAL session_replication_role = replica');
  const branch = await id("INSERT INTO branches(name) VALUES ('Test') RETURNING id");
  const client = await id("INSERT INTO clients(name, mobile, branch_id) VALUES ('Test', '0999000000', $1) RETURNING id", [branch]);
  const user = await id("INSERT INTO hr_users(name, username, password_hash, role) VALUES ('Test', 'probe', 'unused', 'admin') RETURNING id");
  const reason = await id("INSERT INTO system_lists(category, value) VALUES ('collection_partial_payment_reasons', 'probe') RETURNING id");
  await db.query(`INSERT INTO system_lists(category, value, metadata)
    VALUES ('installment_collection_creation_reasons', 'remaining_installment_balance', '{"systemReason":"remaining_installment_balance"}')`);
  await db.query(`INSERT INTO task_type_config
    (task_type, task_family, arabic_label, scheduling_pattern, window_basis, planning_window_days,
     contract_required, allow_multiple, has_due_date, display_order, location_basis, contact_target_visit_type)
    VALUES ('installment_collection', 'collection', 'Test', 'long_window', 'due_date', 15,
            true, true, true, 8, 'contract', 'collection'),
           ('emergency_maintenance', 'emergency', 'Test maintenance', 'immediate', 'none', NULL,
            true, true, false, 7, 'contract', 'service')`);
  await db.query("INSERT INTO exchange_rates(rate, effective_from) VALUES (2000, CURRENT_DATE - 1)");
  await db.query('COMMIT');

  const cases = (['contract', 'maintenance', 'warranty'] as const).flatMap(kind =>
    [false, true].flatMap(usd => [false, true].flatMap(partial =>
      [false, true].filter(office => kind !== 'warranty' || office)
        .map(office => ({ kind, usd, partial, office })),
    )),
  );
  for (const { kind, usd, partial, office } of cases) {
    const maintenance = kind === 'maintenance';
    const warranty = kind === 'warranty';
    const usdLinked = usd && !warranty;
    const balanceTable = warranty ? 'device_warranty_installments' : maintenance ? 'emergency_installments' : 'contract_installments';
    const paymentTable = warranty ? 'device_warranty_payments' : maintenance ? 'emergency_payment_entries' : 'contract_payment_entries';
    const movementSource = warranty ? 'golden_warranty_payment' : maintenance ? 'maintenance_installment_payment' : 'contract_payment';
    const concurrent = !office && !maintenance && !usd && !partial;
    const collected = (partial ? 400 : 1000) * (usdLinked ? 2 : 1);
    const rateSnapshot = usdLinked ? 1000 : null;
    const amountUsd = usdLinked ? 1 : null;
    await db.query('BEGIN');
    await db.query('SET LOCAL session_replication_role = replica');
    const contract = maintenance ? null : await id(
      `INSERT INTO contracts (customer_id, branch_id, status, sale_type, payment_type, installments_count, final_price, usd_rate_snapshot)
       VALUES ($1,$2,'active','direct','installments',1,1000,$3) RETURNING id`, [client, branch, rateSnapshot],
    );
    let installment: number;
    let warrantyDevice: number | null = null;
    if (warranty) {
      warrantyDevice = await id(
        `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status)
         VALUES ($1,$2,$3,'installed') RETURNING id`, [contract, client, branch],
      );
      const warrantyId = await id(
        `INSERT INTO device_warranties(device_id, warranty_type, status, total_value)
         VALUES ($1,'golden','active',1000) RETURNING id`, [warrantyDevice],
      );
      installment = await id(
        `INSERT INTO device_warranty_installments(warranty_id, installment_number, due_date, amount_syp, remaining_balance, confirmed)
         VALUES ($1,1,CURRENT_DATE,1000,1000,true) RETURNING id`, [warrantyId],
      );
    } else if (maintenance) {
      const maintenanceTask = await id(
        `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status)
         VALUES ($1,$2,'emergency_maintenance','emergency','completed') RETURNING id`, [client, branch],
      );
      const costs = await id(
        `INSERT INTO emergency_result_costs(open_task_id, final_decision, installments_confirmed, usd_rate_snapshot)
         VALUES ($1,'resolved',true,$2) RETURNING id`, [maintenanceTask, rateSnapshot],
      );
      installment = await id(
        `INSERT INTO emergency_installments(costs_id, open_task_id, installment_number, due_date, amount_syp, remaining_balance, confirmed, amount_usd)
         VALUES ($1,$2,1,CURRENT_DATE,1000,1000,true,$3) RETURNING id`, [costs, maintenanceTask, amountUsd],
      );
    } else {
      installment = await id(
        `INSERT INTO contract_installments(contract_id, installment_number, due_date, amount_syp, remaining_balance, confirmed, amount_usd)
         VALUES ($1,1,CURRENT_DATE,1000,1000,true,$2) RETURNING id`, [contract, amountUsd],
      );
    }
    const task = await id(
      `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id,
          ${warranty ? 'warranty_installment_id' : maintenance ? 'maintenance_installment_id' : 'installment_id'})
       VALUES ($1,$2,'installment_collection','collection',$5,$3,$6,$4) RETURNING id`,
      [client, branch, contract, installment, office ? 'open' : 'in_execution', warrantyDevice],
    );
    const planningDate = '2026-11-29';
    const visit = await id(
      `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status, scheduled_date)
       VALUES ('service','service',$1,$2,'in_progress',$3) RETURNING id`, [branch, client, planningDate],
    );
    const attempt = await id(
      `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
       VALUES ($1,$2,'installment_collection','service','in_progress') RETURNING id`, [visit, task],
    );
    await db.query('SET LOCAL session_replication_role = origin');
    await db.query('COMMIT');
    await db.query('BEGIN');

    const body: InstallmentCollectionResultBody = {
      final_decision: partial ? 'paid_partial' as const : 'paid_full' as const,
      paid_amount_syp: collected,
      payment_method: 'cash',
      payment_parts: warranty && usd ? [{
        method: 'cash', currency: 'usd', amountValue: collected / 2000, exchangeRate: 9000,
      }] : undefined,
      partial_payment_reason_id: partial ? reason : undefined,
      next_expected_date: partial ? '2030-01-01' : undefined,
      next_priority: partial ? 'medium' as const : undefined,
    };
    if (office) {
      const context = {
        openTaskId: task,
        submissionKey: randomUUID(),
        authorizeBranch: (taskBranch: number) => taskBranch === branch,
      };
      await assert.rejects(applyOfficeInstallmentCollectionResult(
        { ...context, authorizeBranch: () => false }, body, user, db,
      ), { status: 403 });
      const collect = () => applyOfficeInstallmentCollectionResult(
        { ...context, confirmedVisitId: booked ? visit : null }, body, user, db,
      );
      const booked = !usd;
      await expectConflict(collect, /الزيارة/);
      if (booked) {
        await db.query("UPDATE field_visits SET status = 'scheduled' WHERE id = $1", [visit]);
        await db.query("UPDATE visit_tasks SET status = 'pending' WHERE id = $1", [attempt]);
        await db.query("UPDATE open_tasks SET status = 'scheduled', last_waiting_status = 'needs_follow_up' WHERE id = $1", [task]);
        if (partial) {
          await db.query(`INSERT INTO visit_tasks (field_visit_id, task_type, task_family, sequence_no, status)
            VALUES ($1,'installment_collection','service',2,'pending')`, [visit]);
        }
        await expectConflict(() => applyOfficeInstallmentCollectionResult(
          { ...context, confirmedVisitId: null }, body, user, db,
        ), /تغيّر حجز/);
      } else {
        await db.query("UPDATE visit_tasks SET status = 'cancelled' WHERE id = $1", [attempt]);
      }
      if (booked && !partial && kind === 'contract') {
        // Both connections must initially see the scheduled fixture.
        await db.query('COMMIT');
        await db.query('BEGIN');
      }
      const result = await collect();
      assert.equal(result.remainingAfterSyp, partial ? 600 : 0);
      assert.equal(Boolean(result.createdFollowupTaskId), partial);
      assert.deepEqual(await collect(), result);
      await expectConflict(() => applyOfficeInstallmentCollectionResult(
        { ...context, submissionKey: randomUUID() }, body, user, db,
      ), /حالة مهمة التحصيل/);
      await db.query('SET CONSTRAINTS ALL IMMEDIATE');
      const { rows: [officeResult] } = await db.query(
        `SELECT r.visit_task_id, r.execution_channel, e.payload->'visitTask' AS visit_effect,
           (SELECT count(*)::int FROM ${paymentTable} WHERE visit_task_result_id = r.id) AS payments,
           (SELECT count(*)::int FROM visit_task_result_revisions WHERE visit_task_result_id = r.id) AS revisions
         FROM visit_task_results r JOIN task_result_effects e ON e.visit_task_result_id = r.id
         WHERE r.id = $1`, [result.visitTaskResultId],
      );
      assert.deepEqual(officeResult, {
        visit_task_id: null, execution_channel: 'office', visit_effect: null, payments: 1, revisions: 1,
      });
      if (booked) {
        const { rows: [booking] } = await db.query(
          `SELECT v.status AS visit_status, t.status AS task_status, t.execution_notes,
                  e.payload->'detachedBooking' AS effect
             FROM field_visits v JOIN visit_tasks t ON t.field_visit_id = v.id
             JOIN task_result_effects e ON e.visit_task_result_id = $2 WHERE t.id = $1`,
          [attempt, result.visitTaskResultId],
        );
        assert.equal(booking.task_status, 'cancelled');
        assert.equal(booking.visit_status, partial ? 'scheduled' : 'cancelled');
        assert.match(booking.execution_notes, /المكتب/);
        assert.equal(booking.effect.visitCancelled, !partial);
        const planner = {
          userId: user, roleId: 5, isSuperAdmin: false, actingBranchId: branch, allowedBranchIds: [branch],
          grants: [{ permission: 'planning.manage', scope: 'BRANCH' as const }],
        };
        const notices = await loadOfficeCollectionPlanningNotices(db, planner, planningDate);
        assert.equal(notices.some(notice => notice.visitId === String(visit)), !partial);
        assert.deepEqual(await loadOfficeCollectionPlanningNotices(
          db, { ...planner, actingBranchId: branch + 1, allowedBranchIds: [branch + 1] }, planningDate,
        ), []);
        assert.deepEqual(await loadOfficeCollectionPlanningNotices(db, planner, '2026-11-28'), []);
      }
      await db.query('SET CONSTRAINTS ALL DEFERRED');
      if (booked && !partial && kind === 'contract') {
        const field = await pool.connect();
        try {
          const { rows: [{ pid }] } = await field.query('SELECT pg_backend_pid() AS pid');
          await field.query("SET lock_timeout = '5s'");
          const start = field.query(
            `UPDATE field_visits SET status = 'in_progress' WHERE id = $1 AND status = 'scheduled' RETURNING id`,
            [visit],
          ).then(result => ({ count: result.rowCount, error: null }), error => ({ count: null, error }));
          const blocked = await waitsForTransaction(pid);
          await db.query('COMMIT');
          const attemptToStart = await start;
          assert.ok(blocked, 'visit start waited for office collection to commit');
          assert.deepEqual(attemptToStart, { count: 0, error: null });
          await db.query('BEGIN');
          console.log('PostgreSQL: concurrent visit start could not start a visit cancelled by office collection');
        } finally {
          field.release();
        }
      }
      const correction = { resultId: result.visitTaskResultId, authorizeBranch: context.authorizeBranch };
      const reverseOffice = () => reverseOfficeInstallmentCollection(db, task, correction, 'اختبار تصحيح المكتب', user);
      await assert.rejects(reverseOfficeInstallmentCollection(
        db, task, { ...correction, authorizeBranch: () => false }, 'اختبار', user,
      ), { status: 403 });
      await db.query('SAVEPOINT expired_result');
      await db.query("UPDATE visit_task_results SET created_at = now() - interval '49 hours' WHERE id = $1", [result.visitTaskResultId]);
      await expectConflict(reverseOffice, /مهلة تصحيح/);
      await db.query('ROLLBACK TO SAVEPOINT expired_result');
      if (result.createdFollowupTaskId) {
        await db.query('SAVEPOINT used_followup');
        const later = await applyOfficeInstallmentCollectionResult(
          { ...context, openTaskId: result.createdFollowupTaskId, submissionKey: randomUUID() },
          { payment_method: 'cash', final_decision: 'paid_full', paid_amount_syp: usdLinked ? 1200 : 600 },
          user, db,
        );
        assert.equal(later.remainingAfterSyp, 0);
        await expectConflict(reverseOffice, /مهمة المتابعة/);
        await db.query('ROLLBACK TO SAVEPOINT used_followup');
      }
      const reversed = await reverseOffice();
      assert.equal(reversed.cancelledFollowupTaskId, result.createdFollowupTaskId);
      assert.equal(reversed.openTaskStatus, booked ? 'needs_follow_up' : 'open');
      assert.equal(reversed.refundEntryIds.length, 1);
      assert.equal(reversed.fxReversalIds.length, usdLinked ? 1 : 0);
      if (warranty) {
        const original = reversed.reversedEntryIds[0];
        const { rows: [linked] } = await db.query(
          `SELECT refund.reverses_entry_id, payment.entry_type AS original_type, refund.entry_type AS refund_type,
                  EXISTS (SELECT 1 FROM financial_movements reversal JOIN financial_movements movement
                           ON movement.id = reversal.reverses_id
                          WHERE movement.source_ref_id = payment.id AND movement.source_type = 'golden_warranty_payment'
                            AND reversal.source_ref_id = refund.id AND reversal.kind = 'refund') AS ledger_linked
             FROM device_warranty_payments refund JOIN device_warranty_payments payment ON payment.id = refund.reverses_entry_id
            WHERE refund.id = $1`, [reversed.refundEntryIds[0]],
        );
        assert.deepEqual(linked, { reverses_entry_id: original, original_type: 'collection', refund_type: 'refund', ledger_linked: true });
        if (usd) {
          const { rows: [rates] } = await db.query(
            `SELECT payment.exchange_rate::int AS original, refund.exchange_rate::int AS refund
               FROM device_warranty_payments refund JOIN device_warranty_payments payment ON payment.id = refund.reverses_entry_id
              WHERE refund.id = $1`, [reversed.refundEntryIds[0]],
          );
          assert.deepEqual(rates, { original: 2000, refund: 2000 });
        }
        await db.query('SAVEPOINT protected_warranty_payment');
        await assert.rejects(db.query('DELETE FROM device_warranty_payments WHERE id = $1', [reversed.refundEntryIds[0]]), { code: '23514' });
        await db.query('ROLLBACK TO SAVEPOINT protected_warranty_payment');
      }
      await expectConflict(reverseOffice, /سابقاً/);
      await expectConflict(collect, /سبق التراجع/);
      await db.query('SET CONSTRAINTS ALL IMMEDIATE');
      const { rows: [history] } = await db.query(
        `SELECT r.reverted_at IS NOT NULL AS reverted, r.reverted_by,
            e.effect_type, i.remaining_balance::int AS balance,
            (SELECT count(*)::int FROM visit_task_result_revisions rev WHERE rev.visit_task_result_id = r.id) AS revisions
           FROM visit_task_results r JOIN task_result_effects e ON e.id = r.revert_operation_id
           JOIN ${balanceTable} i ON i.id = $2 WHERE r.id = $1`,
        [result.visitTaskResultId, installment],
      );
      assert.deepEqual(history, {
        reverted: true, reverted_by: user, effect_type: 'installment_collection_reversal', balance: 1000, revisions: 1,
      });
      await db.query('SET CONSTRAINTS ALL DEFERRED');
      const replacement = await applyOfficeInstallmentCollectionResult(
        { ...context, submissionKey: randomUUID() }, body, user, db,
      );
      assert.notEqual(replacement.visitTaskResultId, result.visitTaskResultId);
      assert.equal(replacement.remainingAfterSyp, result.remainingAfterSyp);
      await db.query('ROLLBACK');
      console.log(`PostgreSQL: office ${kind}, ${usdLinked ? 'USD-linked' : usd ? 'USD cash' : 'SYP'}, ${partial ? 'partial' : 'full'} and reversal passed`);
      continue;
    }
    const record = (connection = db) => applyInstallmentCollectionResult(attempt, body, user, connection);
    const reverse = (connection = db) => reverseInstallmentCollection(connection, task, 'اختبار العكس', user);
    const result = concurrent ? await raceWithDuplicate(record, /لهذه المحاولة/) : await record();
    assert.equal(result.remainingAfterSyp, partial ? 600 : 0);
    if (partial) assert.ok(result.createdFollowupTaskId);
    await expectConflict(record);
    if (result.createdFollowupTaskId) {
      await db.query('SAVEPOINT used_followup');
      await db.query("UPDATE open_tasks SET status = 'needs_follow_up' WHERE id = $1", [result.createdFollowupTaskId]);
      await expectConflict(reverse, /مهمة المتابعة/);
      await db.query('ROLLBACK TO SAVEPOINT used_followup');
    }
    const reversal = concurrent ? await raceWithDuplicate(reverse, /سابقاً/) : await reverse();
    assert.equal(reversal.refundEntryIds.length, 1);
    assert.equal(reversal.cancelledFollowupTaskId, result.createdFollowupTaskId);
    const { rows: [verified] } = await db.query(
      `SELECT i.remaining_balance::int AS balance,
         (SELECT count(*)::int FROM ${paymentTable} p WHERE p.visit_task_result_id = $2) AS entries,
         (SELECT count(*)::int FROM financial_movements refund
          JOIN financial_movements original ON original.id = refund.reverses_id
          WHERE original.source_ref_id IN (SELECT p.id FROM ${paymentTable} p
            WHERE p.visit_task_result_id = $2 AND p.entry_type = 'collection')
            AND original.source_type = $3 AND original.kind = 'payment') AS reversals,
         (SELECT count(*)::int FROM task_result_effects e WHERE e.visit_task_result_id = $2) AS effects,
         (SELECT count(*)::int FROM branch_fx_differences WHERE visit_task_result_id = $2) AS fx_rows,
         (SELECT COALESCE(sum(difference_syp),0)::int FROM branch_fx_differences WHERE visit_task_result_id = $2) AS fx_net,
         (SELECT COALESCE(sum(CASE WHEN p.entry_type = 'refund' THEN -p.usd_settled ELSE p.usd_settled END),0)::text
          FROM ${paymentTable} p WHERE p.visit_task_result_id = $2) AS usd_net
       FROM ${balanceTable} i WHERE i.id = $1`,
      [installment, result.visitTaskResultId, movementSource],
    );
    assert.equal(Number(verified.usd_net), 0);
    delete verified.usd_net;
    assert.deepEqual(verified, { balance: 1000, entries: 2, reversals: 1, effects: 2, fx_rows: usd ? 2 : 0, fx_net: 0 });
    if (usd) {
      const { rows: [fx] } = await db.query(
        `SELECT original.difference_syp::int AS original, refund.difference_syp::int AS refund
           FROM branch_fx_differences original
           JOIN branch_fx_differences refund ON refund.reverses_id = original.id
          WHERE original.visit_task_result_id = $1`, [result.visitTaskResultId],
      );
      assert.deepEqual(fx, { original: collected / 2, refund: -collected / 2 });
    }
    await expectConflict(reverse, /سابقاً/);
    const replay = await record();
    assert.equal(replay.remainingAfterSyp, partial ? 600 : 0);
    const replayReversal = await reverse();
    assert.equal(replayReversal.reversedEntryIds.length, 1);
    assert.notDeepEqual(replayReversal.reversedEntryIds, reversal.reversedEntryIds);
    await db.query('ROLLBACK');
    console.log(`PostgreSQL: ${kind}, ${usd ? 'USD-linked' : 'SYP'}, ${partial ? 'partial' : 'full'} passed${concurrent ? ' (real lock contention)' : ''}`);
  }

  await db.query('BEGIN');
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query(`INSERT INTO task_type_config
    (task_type, task_family, arabic_label, scheduling_pattern, window_basis, planning_window_days,
     contract_required, allow_multiple, has_due_date, display_order, location_basis, contact_target_visit_type)
    VALUES ('device_delivery', 'delivery', 'Test delivery', 'short_window', 'due_date', 3, true, false, true, 3, 'contract', 'service'),
           ('device_installation', 'delivery', 'Test installation', 'short_window', 'due_date', 3, true, false, true, 4, 'contract', 'service')`);
  const deliveryContract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`,
    [client, branch],
  );
  const device = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status)
     VALUES ($1,$2,$3,'pending_delivery') RETURNING id`,
    [deliveryContract, client, branch],
  );
  const warehousePossession = await id(
    `INSERT INTO device_possession_log(device_id, holder_type, reason)
     VALUES ($1,'warehouse','sale_delivery') RETURNING id`, [device],
  );
  const deliveryVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status)
     VALUES ('service','service',$1,$2,'in_progress') RETURNING id`, [branch, client],
  );
  const deliveryTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id, delivery_address)
     VALUES ($1,$2,'device_delivery','delivery','in_execution',$3,$4,'Test address') RETURNING id`,
    [client, branch, deliveryContract, device],
  );
  const deliveryAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'device_delivery','service','in_progress') RETURNING id`, [deliveryVisit, deliveryTask],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  await db.query('SAVEPOINT stale_delivery');
  await db.query("UPDATE installed_devices SET status = 'active' WHERE id = $1", [device]);
  await expectConflict(() => applyDeviceDeliveryResult(deliveryAttempt, {
    final_decision: 'refused_delivery',
    delivery_address: 'Test address',
  }, user, db), /حالة الجهاز/);
  const { rows: [unchanged] } = await db.query('SELECT status FROM installed_devices WHERE id = $1', [device]);
  assert.equal(unchanged.status, 'active');
  await db.query('ROLLBACK TO SAVEPOINT stale_delivery');
  const delivery = () => applyDeviceDeliveryResult(deliveryAttempt, {
    final_decision: 'delivered_successfully',
    actual_delivery_date: '2026-11-29',
    delivery_address: 'Test address',
    after_delivery_action: 'create_installation_task',
    installation_address_same_as_delivery: true,
    installation_required_date: '2026-12-01',
    customer_acknowledged: true,
  }, user, db);
  const delivered = await delivery();
  const { rows: [{ payload }] } = await db.query(
    "SELECT payload FROM task_result_effects WHERE visit_task_result_id = $1 AND effect_type = 'device_delivery'",
    [delivered.visitTaskResultId],
  );
  assert.equal(payload.device.before.status, 'pending_delivery');
  assert.equal(payload.device.after.status, 'delivered');
  assert.equal(payload.device.after.delivery_date, '2026-11-29');
  assert.equal(payload.openTask.before.status, 'in_execution');
  assert.equal(payload.openTask.after.status, 'completed');
  assert.equal(Number(payload.possession.closed[0].id), warehousePossession);
  assert.ok(payload.possession.createdId);
  assert.ok(delivered.createdInstallationTaskId);
  assert.equal(payload.createdInstallationTaskId, delivered.createdInstallationTaskId);
  // DEC-027 §3: delivery keeps its legacy re-save until its revert ships.
  // A second save is an edit of the same result row, never a second result.
  const edited = await applyDeviceDeliveryResult(deliveryAttempt, {
    final_decision: 'refused_delivery',
    delivery_address: 'Test address',
  }, user, db);
  assert.equal(edited.visitTaskResultId, delivered.visitTaskResultId);
  const { rows: [{ results }] } = await db.query(
    'SELECT count(*)::int AS results FROM visit_task_results WHERE visit_task_id = $1', [deliveryAttempt],
  );
  assert.equal(results, 1);
  console.log('PostgreSQL: delivery journal, possession, installation task and legacy re-save passed');

  // ── DEC-027: HQ delivery («تسليم من المقر») and its revert ──────────────────
  await db.query(readFileSync('migrations/515_office_task_result_permission.sql', 'utf8'));
  const { rows: [resultPermission] } = await db.query(`SELECT allowed_scopes,
      (SELECT count(*)::int FROM role_permission_grants WHERE permission_id = p.id) AS grants
     FROM permissions p WHERE key = 'tasks.results.record_office'`);
  assert.deepEqual(resultPermission, { allowed_scopes: ['BRANCH'], grants: 0 });
  await db.query('SET LOCAL session_replication_role = replica');
  const hqContract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`,
    [client, branch],
  );
  const hqDevice = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status)
     VALUES ($1,$2,$3,'pending_delivery') RETURNING id`,
    [hqContract, client, branch],
  );
  const hqWarehouse = await id(
    `INSERT INTO device_possession_log(device_id, holder_type, reason)
     VALUES ($1,'warehouse','sale_delivery') RETURNING id`, [hqDevice],
  );
  const hqTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, last_waiting_status, contract_id, device_id, delivery_address)
     VALUES ($1,$2,'device_delivery','delivery','scheduled','open',$3,$4,'Test address') RETURNING id`,
    [client, branch, hqContract, hqDevice],
  );
  const hqVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status, scheduled_date)
     VALUES ('service','service',$1,$2,'scheduled','2026-12-02') RETURNING id`, [branch, client],
  );
  const hqAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'device_delivery','service','pending') RETURNING id`, [hqVisit, hqTask],
  );
  await db.query('SET LOCAL session_replication_role = origin');

  const hqContext = { openTaskId: hqTask, submissionKey: randomUUID(), confirmedVisitId: hqVisit, authorizeBranch: (b: number) => b === branch };
  const hqBody = {
    final_decision: 'delivered_successfully' as const,
    delivery_condition: 'perfect' as const,
    customer_acknowledged: true,
    after_delivery_action: 'create_installation_task' as const,
    installation_address_same_as_delivery: false,
    installation_address: 'Home',
    installation_address_text: 'Home',
    installation_required_date: '2026-12-05',
  };
  await db.query('SAVEPOINT hq_refusals');
  await assert.rejects(applyOfficeDeviceDeliveryResult({ ...hqContext, authorizeBranch: () => false }, hqBody, user, db), { status: 403 });
  await assert.rejects(applyOfficeDeviceDeliveryResult(hqContext, { ...hqBody, final_decision: 'rescheduled' }, user, db), { status: 400 });
  await assert.rejects(applyOfficeDeviceDeliveryResult(hqContext, { ...hqBody, update_device_main_address: true }, user, db), { status: 400 });
  await db.query('ROLLBACK TO SAVEPOINT hq_refusals');

  const hq = await applyOfficeDeviceDeliveryResult(hqContext, hqBody, user, db);
  const resent = await applyOfficeDeviceDeliveryResult(hqContext, hqBody, user, db);
  assert.equal(resent.visitTaskResultId, hq.visitTaskResultId, 'a resent request returns the recorded result');
  const { rows: [hqState] } = await db.query(
    `SELECT r.execution_channel, r.visit_task_id, d.status AS device_status, d.delivery_date::text,
            s.delivery_address, s.actual_delivery_date::text, ot.status AS task_status,
            vt.status AS attempt_status, fv.status AS visit_status,
            inst.status AS installation_status, inst.creation_origin,
            e.payload->'detachedBooking' AS detached, e.payload->'visitTask' AS visit_effect,
            (SELECT holder_type FROM device_possession_log WHERE device_id = d.id AND end_at IS NULL) AS holder,
            (SELECT end_at IS NOT NULL FROM device_possession_log WHERE id = $2) AS warehouse_closed
       FROM visit_task_results r
       JOIN visit_task_device_delivery_results s ON s.visit_task_result_id = r.id
       JOIN task_result_effects e ON e.visit_task_result_id = r.id AND e.effect_type = 'device_delivery'
       JOIN open_tasks ot ON ot.id = r.open_task_id
       JOIN installed_devices d ON d.id = ot.device_id
       JOIN visit_tasks vt ON vt.id = $3
       JOIN field_visits fv ON fv.id = vt.field_visit_id
       JOIN open_tasks inst ON inst.id = $4
      WHERE r.id = $1`,
    [hq.visitTaskResultId, hqWarehouse, hqAttempt, hq.createdInstallationTaskId],
  );
  assert.equal(hqState.execution_channel, 'office');
  assert.equal(hqState.visit_task_id, null);
  assert.equal(hqState.visit_effect, null);
  assert.equal(hqState.device_status, 'delivered');
  assert.equal(hqState.delivery_date, hqState.actual_delivery_date);
  assert.match(hqState.delivery_address, /مقر فرع/);
  assert.equal(hqState.task_status, 'completed');
  assert.equal(hqState.attempt_status, 'cancelled');
  assert.equal(hqState.visit_status, 'cancelled');
  assert.equal(hqState.detached.visitCancelled, true);
  assert.equal(hqState.installation_status, 'open');
  assert.equal(hqState.creation_origin, 'system_trigger');
  assert.equal(hqState.holder, 'customer');
  assert.equal(hqState.warehouse_closed, true);
  const planner = {
    userId: user, roleId: 5, isSuperAdmin: false, actingBranchId: branch, allowedBranchIds: [branch],
    grants: [{ permission: 'planning.manage', scope: 'BRANCH' as const }],
  };
  assert.ok((await loadOfficeCollectionPlanningNotices(db, planner, '2026-12-02')).some(n => n.visitId === String(hqVisit)),
    'the planner sees the visit emptied by the HQ delivery');

  // Revert is refused while anything built on the delivery has moved.
  const reverseHq = (reason = 'تصحيح') => reverseOfficeDeviceDelivery(db, hqTask, {
    resultId: hq.visitTaskResultId, authorizeBranch: (b: number) => b === branch,
  }, reason, user);
  await db.query('SET LOCAL session_replication_role = replica');
  const installVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status, scheduled_date)
     VALUES ('service','service',$1,$2,'scheduled','2026-12-05') RETURNING id`, [branch, client],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  await db.query('SAVEPOINT hq_booked_installation');
  await db.query(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'device_installation','service','pending')`, [installVisit, hq.createdInstallationTaskId],
  );
  await expectConflict(() => reverseHq(), /مهمة التركيب/);
  await db.query('ROLLBACK TO SAVEPOINT hq_booked_installation');
  await db.query('SAVEPOINT hq_device_moved');
  await db.query("UPDATE installed_devices SET status = 'installed' WHERE id = $1", [hqDevice]);
  await expectConflict(() => reverseHq(), /الجهاز/);
  await db.query('ROLLBACK TO SAVEPOINT hq_device_moved');

  const reverted = await reverseHq('سُجّل التسليم على الزبون الخطأ');
  assert.equal(reverted.openTaskStatus, 'open', 'a detached task waits again');
  assert.equal(reverted.cancelledInstallationTaskId, hq.createdInstallationTaskId);
  const { rows: [afterRevert] } = await db.query(
    `SELECT d.status AS device_status, d.delivery_date, ot.status AS task_status, r.reverted_at IS NOT NULL AS stamped,
            r.revert_operation_id, inst.status AS installation_status,
            (SELECT count(*)::int FROM device_possession_log WHERE device_id = d.id AND holder_type = 'customer') AS customer_rows,
            (SELECT end_at IS NULL FROM device_possession_log WHERE id = $2) AS warehouse_open,
            (SELECT reference_id FROM task_activity_log WHERE task_id = ot.id AND event_type = 'result_reverted'
              ORDER BY id DESC LIMIT 1) AS log_reference
       FROM visit_task_results r
       JOIN open_tasks ot ON ot.id = r.open_task_id
       JOIN installed_devices d ON d.id = ot.device_id
       JOIN open_tasks inst ON inst.id = $3
      WHERE r.id = $1`,
    [hq.visitTaskResultId, hqWarehouse, hq.createdInstallationTaskId],
  );
  assert.equal(afterRevert.device_status, 'pending_delivery');
  assert.equal(afterRevert.delivery_date, null);
  assert.equal(afterRevert.task_status, 'open');
  assert.equal(afterRevert.stamped, true);
  assert.equal(afterRevert.installation_status, 'cancelled');
  assert.equal(afterRevert.customer_rows, 0);
  assert.equal(afterRevert.warehouse_open, true);
  assert.equal(Number(afterRevert.log_reference), Number(afterRevert.revert_operation_id));
  await expectConflict(() => reverseHq(), /سابقاً/);
  await assert.rejects(applyOfficeDeviceDeliveryResult(hqContext, hqBody, user, db), { status: 409 },
    'the reverted request key cannot record again');

  // A redo is a new result row on the same task.
  const redo = await applyOfficeDeviceDeliveryResult({ ...hqContext, submissionKey: randomUUID(), confirmedVisitId: undefined },
    { ...hqBody, after_delivery_action: 'none' }, user, db);
  assert.notEqual(redo.visitTaskResultId, hq.visitTaskResultId);
  const { rows: [{ office_results }] } = await db.query(
    "SELECT count(*)::int AS office_results FROM visit_task_results WHERE open_task_id = $1 AND execution_channel = 'office'", [hqTask],
  );
  assert.equal(office_results, 2);
  console.log('PostgreSQL: HQ delivery record, detach, resend, revert blockers, revert and redo passed');

  // ── DEC-027: gift delivery from the office and its revert ──────────────────
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query(`INSERT INTO task_type_config
    (task_type, task_family, arabic_label, scheduling_pattern, window_basis, planning_window_days,
     contract_required, allow_multiple, has_due_date, display_order, location_basis, contact_target_visit_type)
    VALUES ('gift_delivery', 'delivery', 'Test gift', 'short_window', 'due_date', 3, false, true, true, 5, 'client', 'service')
    ON CONFLICT DO NOTHING`);
  const giftDefinition = await id("INSERT INTO gift_definitions(name) VALUES ('Probe gift') RETURNING id");
  const giftRecord = (status: string) => id(
    `INSERT INTO gift_records(gift_definition_id, beneficiary_type, beneficiary_client_id, beneficiary_name_snapshot,
       condition_label, promised_quantity, approved_quantity, status)
     VALUES ($1,'contract_customer',$2,'Test','probe',1,1,$3) RETURNING id`, [giftDefinition, client, status],
  );
  const giftA = await giftRecord('delivery_task_created');
  const giftB = await giftRecord('delivery_task_created');
  const giftTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status)
     VALUES ($1,$2,'gift_delivery','delivery','needs_follow_up') RETURNING id`, [client, branch],
  );
  await db.query(
    'INSERT INTO gift_delivery_task_records(open_task_id, gift_record_id) VALUES ($1,$2), ($1,$3)',
    [giftTask, giftA, giftB],
  );
  await db.query('SET LOCAL session_replication_role = origin');

  const giftContext = { openTaskId: giftTask, submissionKey: randomUUID(), authorizeBranch: (b: number) => b === branch };
  const giftBody = { final_decision: 'delivered_successfully' as const, customer_acknowledged: true, notes: 'probe' };
  await db.query('SAVEPOINT gift_refusals');
  await assert.rejects(applyOfficeGiftDeliveryResult(giftContext, { ...giftBody, customer_acknowledged: false }, user, db), { status: 400 });
  await assert.rejects(applyOfficeGiftDeliveryResult(giftContext, { ...giftBody, final_decision: 'refused_gift', refusal_reason_id: 1 }, user, db), { status: 400 });
  await assert.rejects(applyOfficeGiftDeliveryResult({ ...giftContext, authorizeBranch: () => false }, giftBody, user, db), { status: 403 });
  await db.query("UPDATE gift_records SET status = 'delivered' WHERE id = $1", [giftB]);
  await expectConflict(() => applyOfficeGiftDeliveryResult(giftContext, giftBody, user, db), /لم تعد بانتظار التسليم/);
  await db.query('ROLLBACK TO SAVEPOINT gift_refusals');

  const gift = await applyOfficeGiftDeliveryResult(giftContext, giftBody, user, db);
  assert.deepEqual(gift.giftRecordIds, [giftA, giftB]);
  assert.equal((await applyOfficeGiftDeliveryResult(giftContext, giftBody, user, db)).visitTaskResultId, gift.visitTaskResultId);
  const { rows: [giftState] } = await db.query(
    `SELECT r.execution_channel, ot.status AS task_status,
            (SELECT array_agg(status ORDER BY id) FROM gift_records WHERE id = ANY($2::int[])) AS statuses,
            (SELECT count(*)::int FROM visit_task_gift_delivery_results WHERE visit_task_result_id = r.id) AS side_rows,
            (SELECT count(*)::int FROM gift_record_events WHERE event_type = 'delivery_result_recorded'
               AND metadata->>'visitTaskResultId' = r.id::text) AS events,
            e.payload->'visitTask' AS visit_effect, e.payload->'openTask'->'before'->>'status' AS task_before
       FROM visit_task_results r
       JOIN open_tasks ot ON ot.id = r.open_task_id
       JOIN task_result_effects e ON e.visit_task_result_id = r.id AND e.effect_type = 'gift_delivery'
      WHERE r.id = $1`, [gift.visitTaskResultId, [giftA, giftB]],
  );
  assert.deepEqual(giftState, {
    execution_channel: 'office', task_status: 'completed', statuses: ['delivered', 'delivered'],
    side_rows: 2, events: 2, visit_effect: null, task_before: 'needs_follow_up',
  });

  const reverseGift = (reason = 'تصحيح') => reverseOfficeGiftDelivery(db, giftTask, {
    resultId: gift.visitTaskResultId, authorizeBranch: (b: number) => b === branch,
  }, reason, user);
  await db.query('SAVEPOINT gift_later_event');
  await db.query(
    `INSERT INTO gift_record_events(gift_record_id, event_type, previous_status, new_status)
     VALUES ($1, 'note_added', 'delivered', 'delivered')`, [giftB],
  );
  await expectConflict(() => reverseGift(), /حدث لاحق/);
  await db.query('ROLLBACK TO SAVEPOINT gift_later_event');

  const giftReverted = await reverseGift('سُلّمت للمستفيد الخطأ');
  assert.equal(giftReverted.openTaskStatus, 'needs_follow_up');
  const { rows: [giftAfter] } = await db.query(
    `SELECT ot.status, r.reverted_at IS NOT NULL AS stamped,
            (SELECT array_agg(status ORDER BY id) FROM gift_records WHERE id = ANY($2::int[])) AS statuses,
            (SELECT count(*)::int FROM gift_record_events WHERE event_type = 'delivery_result_reverted'
               AND metadata->>'visitTaskResultId' = r.id::text) AS revert_events
       FROM visit_task_results r JOIN open_tasks ot ON ot.id = r.open_task_id WHERE r.id = $1`,
    [gift.visitTaskResultId, [giftA, giftB]],
  );
  assert.deepEqual(giftAfter, {
    status: 'needs_follow_up', stamped: true,
    statuses: ['delivery_task_created', 'delivery_task_created'], revert_events: 2,
  });
  await expectConflict(() => reverseGift(), /سابقاً/);

  // The visit path now writes the same journal (DEC-023 D2).
  await db.query('SET LOCAL session_replication_role = replica');
  const giftVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status)
     VALUES ('service','service',$1,$2,'in_progress') RETURNING id`, [branch, client],
  );
  const giftAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'gift_delivery','service','in_progress') RETURNING id`, [giftVisit, giftTask],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  const visitGift = await applyGiftDeliveryResult(giftAttempt, giftBody, user, db);
  const { rows: [{ visit_journal }] } = await db.query(
    `SELECT payload->'visitTask'->>'id' AS visit_journal FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = 'gift_delivery'`, [visitGift.visitTaskResultId],
  );
  assert.equal(Number(visit_journal), giftAttempt);
  console.log('PostgreSQL: office gift delivery record, refusals, resend, revert blocker, revert and visit journal passed');

  // ── DEC-027: VIP card delivery from the office and its revert ──────────────
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query(`INSERT INTO task_type_config
    (task_type, task_family, arabic_label, scheduling_pattern, window_basis, planning_window_days,
     contract_required, allow_multiple, has_due_date, display_order, location_basis, contact_target_visit_type)
    VALUES ('golden_warranty_card_delivery', 'warranty', 'Test card', 'short_window', 'due_date', 3, false, true, true, 6, 'client', 'service')
    ON CONFLICT DO NOTHING`);
  const cardContract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`, [client, branch],
  );
  const cardDevice = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status) VALUES ($1,$2,$3,'active') RETURNING id`,
    [cardContract, client, branch],
  );
  const cardWarranty = await id(
    `INSERT INTO device_warranties(device_id, warranty_type, status, total_value) VALUES ($1,'golden','active',100) RETURNING id`, [cardDevice],
  );
  const cardTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, device_id)
     VALUES ($1,$2,'golden_warranty_card_delivery','warranty','open',$3) RETURNING id`, [client, branch, cardDevice],
  );
  await db.query('INSERT INTO open_task_golden_warranties(task_id, warranty_id) VALUES ($1,$2)', [cardTask, cardWarranty]);
  await db.query('SET LOCAL session_replication_role = origin');

  const cardContext = { openTaskId: cardTask, submissionKey: randomUUID(), authorizeBranch: (b: number) => b === branch };
  const cardBody = { final_decision: 'delivered' as const, recipient_type: 'customer' as const };
  await db.query('SAVEPOINT card_refusals');
  await assert.rejects(applyOfficeGoldenWarrantyCardDeliveryResult(cardContext, { ...cardBody, final_decision: 'rescheduled' }, user, db), { status: 400 });
  await assert.rejects(applyOfficeGoldenWarrantyCardDeliveryResult({ ...cardContext, authorizeBranch: () => false }, cardBody, user, db), { status: 403 });
  await db.query('ROLLBACK TO SAVEPOINT card_refusals');

  const card = await applyOfficeGoldenWarrantyCardDeliveryResult(cardContext, cardBody, user, db);
  assert.equal(card.deliveredCount, 1);
  assert.equal((await applyOfficeGoldenWarrantyCardDeliveryResult(cardContext, cardBody, user, db)).visitTaskResultId, card.visitTaskResultId);
  const { rows: [cardState] } = await db.query(
    `SELECT r.execution_channel, ot.status AS task_status, l.link_status, w.card_delivery_task_id,
            e.payload->'cards'->0->'before'->>'linkStatus' AS before_link, e.payload->'visitTask' AS visit_effect
       FROM visit_task_results r
       JOIN open_tasks ot ON ot.id = r.open_task_id
       JOIN open_task_golden_warranties l ON l.task_id = ot.id
       JOIN device_warranties w ON w.id = l.warranty_id
       JOIN task_result_effects e ON e.visit_task_result_id = r.id AND e.effect_type = 'golden_warranty_card_delivery'
      WHERE r.id = $1`, [card.visitTaskResultId],
  );
  assert.deepEqual(cardState, {
    execution_channel: 'office', task_status: 'completed', link_status: 'delivered',
    card_delivery_task_id: cardTask, before_link: 'active', visit_effect: null,
  });

  const reverseCard = (reason = 'تصحيح') => reverseOfficeGoldenCardDelivery(db, cardTask, {
    resultId: card.visitTaskResultId, authorizeBranch: (b: number) => b === branch,
  }, reason, user);
  await db.query('SAVEPOINT card_moved');
  await db.query('UPDATE device_warranties SET card_delivery_task_id = NULL WHERE id = $1', [cardWarranty]);
  await expectConflict(() => reverseCard(), /كرت الكفالة/);
  await db.query('ROLLBACK TO SAVEPOINT card_moved');

  const cardReverted = await reverseCard('الكرت لم يُسلَّم فعلياً');
  assert.equal(cardReverted.openTaskStatus, 'open');
  const { rows: [cardAfter] } = await db.query(
    `SELECT ot.status, r.reverted_at IS NOT NULL AS stamped, l.link_status, w.card_delivery_task_id
       FROM visit_task_results r
       JOIN open_tasks ot ON ot.id = r.open_task_id
       JOIN open_task_golden_warranties l ON l.task_id = ot.id
       JOIN device_warranties w ON w.id = l.warranty_id
      WHERE r.id = $1`, [card.visitTaskResultId],
  );
  assert.deepEqual(cardAfter, { status: 'open', stamped: true, link_status: 'active', card_delivery_task_id: null });
  await expectConflict(() => reverseCard(), /سابقاً/);

  // A redo records again; the visit path writes the same journal.
  await applyOfficeGoldenWarrantyCardDeliveryResult({ ...cardContext, submissionKey: randomUUID() }, {
    ...cardBody, recipient_type: 'other', recipient_name: 'أخو الزبون',
  } as any, user, db);
  // D19: the recipient is in the journal, not only in the notes.
  const { rows: [cardRecipient] } = await db.query(
    `SELECT e.payload->'recipient' AS recipient, r.closing_notes FROM task_result_effects e
       JOIN visit_task_results r ON r.id = e.visit_task_result_id
      WHERE r.open_task_id = $1 AND r.reverted_at IS NULL AND e.effect_type = 'golden_warranty_card_delivery'`, [cardTask],
  );
  assert.deepEqual(cardRecipient.recipient, { type: 'other', name: 'أخو الزبون' });
  assert.equal(cardRecipient.closing_notes, 'تم تسليم الكرت إلى: أخو الزبون');
  await reverseOfficeGoldenCardDelivery(db, cardTask, {
    resultId: Number((await db.query(
      `SELECT id FROM visit_task_results WHERE open_task_id = $1 AND reverted_at IS NULL AND execution_channel = 'office'`, [cardTask],
    )).rows[0].id),
    authorizeBranch: () => true,
  }, 'تصحيح ثانٍ', user);
  await db.query('SET LOCAL session_replication_role = replica');
  const cardVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status)
     VALUES ('service','service',$1,$2,'in_progress') RETURNING id`, [branch, client],
  );
  const cardAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'golden_warranty_card_delivery','service','in_progress') RETURNING id`, [cardVisit, cardTask],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  const visitCard = await applyGoldenWarrantyCardDeliveryResult(cardAttempt, cardBody, user, db);
  const { rows: [{ visit_journal: cardVisitJournal }] } = await db.query(
    `SELECT payload->'visitTask'->>'id' AS visit_journal FROM task_result_effects
      WHERE visit_task_result_id = $1 AND effect_type = 'golden_warranty_card_delivery'`, [visitCard.visitTaskResultId],
  );
  assert.equal(Number(cardVisitJournal), cardAttempt);
  console.log('PostgreSQL: office VIP card delivery record, refusals, resend, revert blocker, revert, redo and visit journal passed');

  // ── DEC-027: golden warranty offer activated in the office, and its revert ──
  await db.query(readFileSync('migrations/516_golden_offer_office_revert.sql', 'utf8'));
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query(`INSERT INTO task_type_config
    (task_type, task_family, arabic_label, scheduling_pattern, window_basis, planning_window_days,
     contract_required, allow_multiple, has_due_date, display_order, location_basis, contact_target_visit_type)
    VALUES ('golden_warranty_offer', 'warranty', 'Test offer', 'short_window', 'due_date', 3, false, true, true, 7, 'client', 'service'),
           ('installment_collection', 'collection', 'Test collection', 'short_window', 'due_date', 3, false, true, true, 8, 'client', 'service')
    ON CONFLICT DO NOTHING`);
  await db.query(
    `INSERT INTO system_lists(category, value, metadata, is_active)
     VALUES ('installment_collection_creation_reasons', 'probe golden installment', '{"systemReason":"golden_warranty_receivable_due"}'::jsonb, TRUE)`,
  );
  const offerContract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`, [client, branch],
  );
  const offerDevice = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status) VALUES ($1,$2,$3,'active') RETURNING id`,
    [offerContract, client, branch],
  );
  const offerTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, device_id, contract_id)
     VALUES ($1,$2,'golden_warranty_offer','warranty','open',$3,$4) RETURNING id`, [client, branch, offerDevice, offerContract],
  );
  await db.query('SET LOCAL session_replication_role = origin');

  const offerContext = { openTaskId: offerTask, submissionKey: randomUUID(), authorizeBranch: (b: number) => b === branch };
  const offerBody = {
    final_decision: 'activated' as const,
    receipt_date: '2026-11-29',
    devices: [{
      installedDeviceId: offerDevice, months: 12, totalValue: 300000, paymentType: 'installment' as const,
      installments: [
        { installmentNumber: 1, dueDate: '2030-01-01', amountSyp: 100000 },
        { installmentNumber: 2, dueDate: '2030-02-01', amountSyp: 100000 },
      ],
      payments: [{ method: 'cash', currency: 'SYP', amountValue: 100000 }],
    }],
  };
  await db.query('SAVEPOINT offer_refusals');
  await assert.rejects(applyOfficeGoldenWarrantyOfferResult(offerContext, { final_decision: 'rescheduled', reason_code: 'x', expected_date: '2030-01-01' } as any, user, db), { status: 400 });
  await assert.rejects(applyOfficeGoldenWarrantyOfferResult({ ...offerContext, authorizeBranch: () => false }, offerBody as any, user, db), { status: 403 });
  await db.query('ROLLBACK TO SAVEPOINT offer_refusals');

  const offer = await applyOfficeGoldenWarrantyOfferResult(offerContext, offerBody as any, user, db);
  assert.equal(offer.createdWarrantyIds.length, 1);
  const offerWarranty = Number(offer.createdWarrantyIds[0]);
  assert.deepEqual((await applyOfficeGoldenWarrantyOfferResult(offerContext, offerBody as any, user, db)).createdWarrantyIds, [offerWarranty]);
  const ledger = async () => (await db.query(
    `SELECT kind, count(*)::int AS rows, sum(amount_syp)::int AS total FROM financial_movements
      WHERE source_id = $1 AND source_type IN ('golden_warranty', 'golden_warranty_installment', 'golden_warranty_payment')
      GROUP BY kind ORDER BY kind`, [offerWarranty],
  )).rows;
  assert.deepEqual(await ledger(), [
    { kind: 'charge', rows: 3, total: 300000 },
    { kind: 'payment', rows: 1, total: 100000 },
  ]);
  const { rows: [offerState] } = await db.query(
    `SELECT w.status, d.golden_warranty_end_date IS NOT NULL AS device_end_set, ot.status AS task_status,
            (SELECT count(*)::int FROM device_warranty_payments WHERE warranty_id = w.id AND visit_task_result_id = $2) AS linked_payments,
            (SELECT count(*)::int FROM open_tasks WHERE warranty_installment_id IN
               (SELECT id FROM device_warranty_installments WHERE warranty_id = w.id) AND status = 'open') AS collection_tasks
       FROM device_warranties w JOIN installed_devices d ON d.id = w.device_id
       JOIN open_tasks ot ON ot.id = $3 WHERE w.id = $1`, [offerWarranty, offer.visitTaskResultId, offerTask],
  );
  assert.deepEqual(offerState, { status: 'active', device_end_set: true, task_status: 'completed', linked_payments: 1, collection_tasks: 2 });

  const reverseOffer = (reason = 'تصحيح') => reverseOfficeGoldenOffer(db, offerTask, {
    resultId: offer.visitTaskResultId, authorizeBranch: (b: number) => b === branch,
  }, reason, user);
  // D15 blockers: an installment collected, a VIP card task linked.
  await db.query('SAVEPOINT offer_collected');
  const { rows: [firstInstallment] } = await db.query(
    'SELECT id FROM device_warranty_installments WHERE warranty_id = $1 ORDER BY installment_number LIMIT 1', [offerWarranty],
  );
  await db.query(
    `INSERT INTO device_warranty_payments(warranty_id, method, currency, amount_value, amount_syp, entry_type, installment_id)
     VALUES ($1,'cash','SYP',50000,50000,'collection',$2)`, [offerWarranty, firstInstallment.id],
  );
  await db.query('SELECT recompute_warranty_installment_balance($1)', [firstInstallment.id]);
  await expectConflict(() => reverseOffer(), /دفعة لاحقة|حُصّل/);
  await db.query('ROLLBACK TO SAVEPOINT offer_collected');
  await db.query('SAVEPOINT offer_card');
  await db.query('SET LOCAL session_replication_role = replica');
  const offerCardTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, device_id)
     VALUES ($1,$2,'golden_warranty_card_delivery','warranty','open',$3) RETURNING id`, [client, branch, offerDevice],
  );
  await db.query('INSERT INTO open_task_golden_warranties(task_id, warranty_id) VALUES ($1,$2)', [offerCardTask, offerWarranty]);
  await db.query('SET LOCAL session_replication_role = origin');
  await expectConflict(() => reverseOffer(), /كرت الكفالة/);
  await db.query('ROLLBACK TO SAVEPOINT offer_card');

  const offerReverted = await reverseOffer('فُعّلت على الجهاز الخطأ');
  assert.equal(offerReverted.openTaskStatus, 'open');
  assert.deepEqual(await ledger(), [
    { kind: 'charge', rows: 3, total: 300000 },
    { kind: 'discount', rows: 3, total: 300000 },
    { kind: 'payment', rows: 1, total: 100000 },
    { kind: 'refund', rows: 1, total: 100000 },
  ]);
  const { rows: [{ unreversed }] } = await db.query(
    `SELECT count(*)::int AS unreversed FROM financial_movements m
      WHERE m.source_id = $1 AND m.source_type IN ('golden_warranty', 'golden_warranty_installment', 'golden_warranty_payment')
        AND m.kind IN ('charge', 'payment')
        AND NOT EXISTS (SELECT 1 FROM financial_movements r WHERE r.reverses_id = m.id)`, [offerWarranty],
  );
  assert.equal(unreversed, 0, 'every charge and payment has its opposite movement');
  const { rows: [offerAfter] } = await db.query(
    `SELECT w.status, w.cancellation_reason, d.golden_warranty_end_date, ot.status AS task_status,
            r.reverted_at IS NOT NULL AS stamped,
            (SELECT count(*)::int FROM device_warranty_payments WHERE warranty_id = w.id AND entry_type = 'refund' AND reverses_entry_id IS NOT NULL) AS refunds,
            (SELECT count(*)::int FROM open_tasks WHERE warranty_installment_id IN
               (SELECT id FROM device_warranty_installments WHERE warranty_id = w.id) AND status = 'cancelled') AS cancelled_tasks
       FROM device_warranties w JOIN installed_devices d ON d.id = w.device_id
       JOIN open_tasks ot ON ot.id = $2 JOIN visit_task_results r ON r.id = $3 WHERE w.id = $1`,
    [offerWarranty, offerTask, offer.visitTaskResultId],
  );
  assert.deepEqual(offerAfter, {
    status: 'cancelled', cancellation_reason: 'result_reverted', golden_warranty_end_date: null,
    task_status: 'open', stamped: true, refunds: 1, cancelled_tasks: 2,
  });
  await expectConflict(() => reverseOffer(), /سابقاً/);
  // A redo activates a new warranty on the same device.
  const redoOffer = await applyOfficeGoldenWarrantyOfferResult({ ...offerContext, submissionKey: randomUUID() }, offerBody as any, user, db);
  assert.notEqual(Number(redoOffer.createdWarrantyIds[0]), offerWarranty);
  // D19: the correction reads the terms back from the warranty it created.
  const offerForm = await describeResultCorrection(db, offerTask, Number(redoOffer.visitTaskResultId), { visit: () => false, office: () => true });
  const offerTerms = (offerForm.saved as any).warranties;
  assert.equal(offerTerms.length, 1);
  assert.deepEqual(
    { id: offerTerms[0].warrantyId, months: offerTerms[0].months, value: offerTerms[0].totalValue, type: offerTerms[0].paymentType },
    { id: Number(redoOffer.createdWarrantyIds[0]), months: 12, value: 300000, type: 'installment' },
  );
  assert.ok(offerTerms[0].startDate && offerTerms[0].endDate);
  console.log('PostgreSQL: office golden offer activation, refusals, resend, D15 blockers, money revert (discount + refund) and redo passed');

  // ── DEC-027 D9: device demo in the office, and its revert ─────────────────
  await db.query(readFileSync('migrations/522_demo_offer_extension_reason.sql', 'utf8'));
  const extensionReason = await id(
    `INSERT INTO system_lists(category, value, is_active) VALUES ('device_demo_reschedule_reasons', 'probe_wait_salary', TRUE)
     ON CONFLICT (category, value) DO UPDATE SET is_active = TRUE RETURNING id`,
  );
  const wrongListReason = await id(
    `INSERT INTO system_lists(category, value, is_active) VALUES ('device_demo_cancellation_reasons', 'probe_wrong_list', TRUE)
     ON CONFLICT (category, value) DO UPDATE SET is_active = TRUE RETURNING id`,
  );
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query(`INSERT INTO task_type_config
    (task_type, task_family, arabic_label, scheduling_pattern, window_basis, planning_window_days,
     contract_required, allow_multiple, has_due_date, display_order, location_basis, contact_target_visit_type)
    VALUES ('device_demo', 'sales', 'Test demo', 'short_window', 'due_date', 3, false, true, true, 9, 'client', 'marketing')
    ON CONFLICT DO NOTHING`);
  const demoModel = await id("INSERT INTO device_models(name, name_en, is_active) VALUES ('Probe RO', 'Probe RO', TRUE) RETURNING id");
  const demoTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status)
     VALUES ($1,$2,'device_demo','sales','open') RETURNING id`, [client, branch],
  );
  const preparedOffer = await id(
    `INSERT INTO open_task_pre_offers(open_task_id, device_model_id, offer_type, quantity, total_amount, currency)
     VALUES ($1,$2,'cash',1,5000000,'SYP') RETURNING id`, [demoTask, demoModel],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  const { rows: [preparedBefore] } = await db.query('SELECT * FROM open_task_pre_offers WHERE id = $1', [preparedOffer]);

  const demoContext = { openTaskId: demoTask, submissionKey: randomUUID(), authorizeBranch: (b: number) => b === branch };
  const demoBody = {
    final_decision: 'offer_presented' as const,
    expected_date: '2030-01-01',
    offers: [
      { open_task_pre_offer_id: preparedOffer, device_model_id: demoModel, offer_type: 'cash' as const, quantity: 1,
        total_amount: 4800000, currency: 'SYP', customer_response: 'accepted' as const, no_closing_reason: 'probe' },
      { device_model_id: demoModel, offer_type: 'installment' as const, quantity: 1, installment_months: 6,
        total_amount: 6000000, currency: 'SYP', customer_response: 'extension_requested' as const, no_closing_reason: 'probe',
        extension_reason_id: extensionReason },
    ],
  };
  await db.query('SAVEPOINT demo_refusals');
  await assert.rejects(applyOfficeDeviceDemoResult(demoContext, { final_decision: 'rescheduled', reason_code_id: 1, expected_date: '2030-01-01' } as any, user, db), { status: 400 });
  await assert.rejects(applyOfficeDeviceDemoResult({ ...demoContext, authorizeBranch: () => false }, demoBody as any, user, db), { status: 403 });
  // An extension reason from another list is refused.
  await assert.rejects(applyOfficeDeviceDemoResult(demoContext, {
    ...demoBody, offers: [demoBody.offers[0], { ...demoBody.offers[1], extension_reason_id: wrongListReason }],
  } as any, user, db), { status: 400 });
  await db.query('ROLLBACK TO SAVEPOINT demo_refusals');

  const demo = await applyOfficeDeviceDemoResult(demoContext, demoBody as any, user, db);
  assert.equal((await applyOfficeDeviceDemoResult(demoContext, demoBody as any, user, db)).visitTaskResultId, demo.visitTaskResultId);
  const { rows: demoOffers } = await db.query(
    'SELECT id, total_amount::int, source_customer_pre_offer_id, sale_reference_number FROM open_task_pre_offers WHERE open_task_id = $1 ORDER BY id',
    [demoTask],
  );
  assert.equal(demoOffers.length, 2, 'the prepared offer was updated and one offer added');
  assert.equal(demoOffers[0].total_amount, 4800000);
  assert.ok(demoOffers[0].sale_reference_number, 'the accepted offer has a sale reference');
  const customerOfferIds = demoOffers.map((row: any) => Number(row.source_customer_pre_offer_id));
  assert.equal(customerOfferIds.every(Boolean), true);
  const { rows: demoReasons } = await db.query(
    'SELECT response_state, extension_reason_id FROM customer_device_pre_offers WHERE id = ANY($1::int[]) ORDER BY id', [customerOfferIds],
  );
  assert.deepEqual(demoReasons, [
    { response_state: 'accepted', extension_reason_id: null },
    { response_state: 'extension_requested', extension_reason_id: extensionReason },
  ]);
  const { rows: [demoState] } = await db.query(
    `SELECT r.execution_channel, ot.status, e.payload->'visitTask' AS visit_effect,
            jsonb_array_length(e.payload->'customerOffers'->'createdIds') AS created
       FROM visit_task_results r JOIN open_tasks ot ON ot.id = r.open_task_id
       JOIN task_result_effects e ON e.visit_task_result_id = r.id AND e.effect_type = 'device_demo'
      WHERE r.id = $1`, [demo.visitTaskResultId],
  );
  assert.deepEqual(demoState, { execution_channel: 'office', status: 'completed', visit_effect: null, created: 2 });

  const reverseDemo = (reason = 'تصحيح') => reverseOfficeDeviceDemo(db, demoTask, {
    resultId: demo.visitTaskResultId, authorizeBranch: (b: number) => b === branch,
  }, reason, user);
  // D3: a contract created from the accepted offer blocks the revert.
  await db.query('SAVEPOINT demo_contract');
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type, sale_reference_number)
     VALUES ($1,$2,'active','direct',$3)`, [client, branch, demoOffers[0].sale_reference_number],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  await expectConflict(() => reverseDemo(), /العقد/);
  await db.query('ROLLBACK TO SAVEPOINT demo_contract');
  // An offer edited after the result blocks it too.
  await db.query('SAVEPOINT demo_edited');
  await db.query("UPDATE customer_device_pre_offers SET response_notes = 'later', updated_at = NOW() + interval '1 second' WHERE id = $1", [customerOfferIds[1]]);
  await expectConflict(() => reverseDemo(), /عروض الزبون|تغيّر/);
  await db.query('ROLLBACK TO SAVEPOINT demo_edited');

  const demoReverted = await reverseDemo('العروض سُجّلت على المهمة الخطأ');
  assert.equal(demoReverted.openTaskStatus, 'open');
  const { rows: [demoAfter] } = await db.query(
    `SELECT ot.status, r.reverted_at IS NOT NULL AS stamped,
            (SELECT count(*)::int FROM open_task_pre_offers WHERE open_task_id = ot.id) AS task_offers,
            (SELECT count(*)::int FROM customer_device_pre_offers WHERE id = ANY($3::bigint[])) AS customer_offers
       FROM visit_task_results r JOIN open_tasks ot ON ot.id = r.open_task_id WHERE r.id = $1 AND ot.id = $2`,
    [demo.visitTaskResultId, demoTask, customerOfferIds],
  );
  assert.deepEqual(demoAfter, { status: 'open', stamped: true, task_offers: 1, customer_offers: 0 });
  const { rows: [preparedAfter] } = await db.query('SELECT * FROM open_task_pre_offers WHERE id = $1', [preparedOffer]);
  for (const column of ['total_amount', 'source_customer_pre_offer_id', 'sale_reference_number', 'closed_by_employee_id', 'no_closing_reason']) {
    assert.equal(String(preparedAfter[column] ?? ''), String(preparedBefore[column] ?? ''), `prepared offer ${column} restored`);
  }
  await expectConflict(() => reverseDemo(), /سابقاً/);
  console.log('PostgreSQL: office device demo offers, refusals, resend, contract and edited-offer blockers, revert (restore + remove) passed');

  // ── DEC-023 phase 1: revert a visit result, then enter it again ───────────
  await db.query('SET CONSTRAINTS ALL IMMEDIATE');
  const { rowCount: has517 } = await db.query(
    "SELECT 1 FROM information_schema.columns WHERE table_name = 'field_visits' AND column_name = 'completed_at'",
  );
  if (!has517) await db.query(readFileSync('migrations/517_visit_result_revert.sql', 'utf8'));
  const { rowCount: has518 } = await db.query("SELECT 1 FROM pg_trigger WHERE tgname = 'trg_protect_reverted_task_result'");
  if (!has518) await db.query(readFileSync('migrations/518_reverted_result_immutable.sql', 'utf8'));
  const { rowCount: has519 } = await db.query(
    "SELECT 1 FROM information_schema.columns WHERE table_name = 'device_technical_states' AND column_name = 'voided_at'",
  );
  if (!has519) await db.query(readFileSync('migrations/519_technical_state_void.sql', 'utf8'));
  const { rowCount: has520 } = await db.query(
    "SELECT 1 FROM pg_constraint WHERE conname = 'task_activity_log_event_type_check' AND pg_get_constraintdef(oid) LIKE '%result_corrected%'",
  );
  if (!has520) await db.query(readFileSync('migrations/520_result_simple_correction.sql', 'utf8'));
  const { rows: [editPermission] } = await db.query(
    "SELECT allowed_scopes FROM permissions WHERE key = 'field_visits.edit_results'",
  );
  if (!has517) assert.deepEqual(editPermission?.allowed_scopes, ['GLOBAL', 'BRANCH']);
  await db.query('SET LOCAL session_replication_role = replica');
  const redoContract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`,
    [client, branch],
  );
  const redoDevice = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status)
     VALUES ($1,$2,$3,'pending_delivery') RETURNING id`, [redoContract, client, branch],
  );
  const redoWarehouse = await id(
    `INSERT INTO device_possession_log(device_id, holder_type, reason) VALUES ($1,'warehouse','sale_delivery') RETURNING id`,
    [redoDevice],
  );
  const redoVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status)
     VALUES ('service','service',$1,$2,'in_progress') RETURNING id`, [branch, client],
  );
  const redoTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id, delivery_address)
     VALUES ($1,$2,'device_delivery','delivery','in_execution',$3,$4,'Test address') RETURNING id`,
    [client, branch, redoContract, redoDevice],
  );
  const redoAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'device_delivery','service','in_progress') RETURNING id`, [redoVisit, redoTask],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  const deliverInVisit = () => applyDeviceDeliveryResult(redoAttempt, {
    final_decision: 'delivered_successfully',
    actual_delivery_date: '2026-11-29',
    delivery_address: 'Test address',
    after_delivery_action: 'create_installation_task',
    installation_address_same_as_delivery: true,
    installation_required_date: '2026-12-01',
    customer_acknowledged: true,
  }, user, db);
  const firstDelivery = await deliverInVisit();
  const revertInVisit = (reason = 'سُجّل التسليم على الجهاز الخطأ') =>
    revertVisitTaskResult(db, redoVisit, redoAttempt, reason, user, () => true);

  // D8/D9: only a completed visit, inside its window.
  await expectConflict(() => revertInVisit(), /بعد اكتمال الزيارة/);
  await db.query("UPDATE field_visits SET status = 'completed', completed_at = NOW() - interval '49 hours' WHERE id = $1", [redoVisit]);
  await expectConflict(() => revertInVisit(), /انتهت مهلة/);
  await db.query("UPDATE field_visits SET status = 'closed' WHERE id = $1", [redoVisit]);
  await expectConflict(() => revertInVisit(), /مُقفلة/);
  await db.query("UPDATE field_visits SET status = 'completed', completed_at = NOW() - interval '1 hour' WHERE id = $1", [redoVisit]);
  await assert.rejects(revertVisitTaskResult(db, redoVisit, redoAttempt, 'x', user, () => false), { status: 403 });
  await assert.rejects(revertVisitTaskResult(db, redoVisit, redoAttempt, '  ', user, () => true), { status: 400 });
  // D3: the installation task it created was pulled into a visit → blocked, named.
  await db.query('SAVEPOINT redo_installation_booked');
  await db.query('SET LOCAL session_replication_role = replica');
  const otherVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status) VALUES ('service','service',$1,$2,'scheduled') RETURNING id`,
    [branch, client],
  );
  await db.query(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'device_installation','service','pending')`, [otherVisit, firstDelivery.createdInstallationTaskId],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  await expectConflict(() => revertInVisit(), /مهمة التركيب/);
  await db.query('ROLLBACK TO SAVEPOINT redo_installation_booked');

  const visitReverted = await revertInVisit();
  assert.equal(visitReverted.openTaskStatus, 'in_execution');
  const { rows: [visitAfterRevert] } = await db.query(
    `SELECT d.status AS device_status, d.delivery_date, vt.status AS attempt_status, ot.status AS task_status,
            inst.status AS installation_status, r.reverted_at IS NOT NULL AS stamped, r.revert_operation_id,
            (SELECT end_at FROM device_possession_log WHERE id = $5) AS warehouse_end,
            (SELECT count(*)::int FROM field_visit_edit_sessions WHERE field_visit_id = $4 AND finished_at IS NULL) AS sessions,
            (SELECT count(*)::int FROM task_activity_log l WHERE l.task_id = ot.id AND l.event_type = 'result_reverted'
               AND l.context = 'result_revert' AND l.reference_id = r.revert_operation_id) AS revert_events
       FROM visit_task_results r
       JOIN visit_tasks vt ON vt.id = r.visit_task_id
       JOIN open_tasks ot ON ot.id = vt.source_open_task_id
       JOIN installed_devices d ON d.id = ot.device_id
       JOIN open_tasks inst ON inst.id = $3
      WHERE r.id = $1 AND vt.id = $2`,
    [firstDelivery.visitTaskResultId, redoAttempt, firstDelivery.createdInstallationTaskId, redoVisit, redoWarehouse],
  );
  assert.deepEqual({ ...visitAfterRevert, revert_operation_id: undefined }, {
    device_status: 'pending_delivery', delivery_date: null, attempt_status: 'in_progress', task_status: 'in_execution',
    installation_status: 'cancelled', stamped: true, revert_operation_id: undefined, warehouse_end: null,
    sessions: 1, revert_events: 1,
  });
  // D5: the reverted row and its revisions stay exactly as they are.
  const refusedD5 = async (sql: string, params: unknown[]) => {
    await db.query('SAVEPOINT d5_guard');
    await assert.rejects(db.query(sql, params), (error: any) => {
      assert.ok(['23514', 'P0001'].includes(error.code), `${sql}: ${error.code} ${error.message}`);
      return true;
    });
    await db.query('ROLLBACK TO SAVEPOINT d5_guard');
  };
  const revertedId = firstDelivery.visitTaskResultId;
  await refusedD5("UPDATE visit_task_results SET final_decision = 'refused_delivery' WHERE id = $1", [revertedId]);
  await refusedD5('UPDATE visit_task_results SET reverted_at = NULL, reverted_by = NULL, revert_reason = NULL, revert_operation_id = NULL WHERE id = $1', [revertedId]);
  await refusedD5('DELETE FROM visit_task_results WHERE id = $1', [revertedId]);
  await refusedD5('DELETE FROM visit_task_result_revisions WHERE visit_task_result_id = $1', [revertedId]);
  await db.query('UPDATE visit_task_results SET updated_at = NOW() WHERE id = $1', [revertedId]);

  // Nothing left to revert on this task; the session cannot end with a task waiting.
  await assert.rejects(revertInVisit(), { status: 404 });
  await expectConflict(() => finishVisitEditSession(db, redoVisit, user, () => true), /المهمة المتبقية/);

  // D4/D5: the new result is a new row on the same attempt; the old row stays.
  const redone = await runWithChangeContext({ changeContext: 'result_redo', referenceId: Number(visitAfterRevert.revert_operation_id) },
    () => deliverInVisit());
  assert.notEqual(redone.visitTaskResultId, firstDelivery.visitTaskResultId);
  const { rows: [rows] } = await db.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE reverted_at IS NULL)::int AS active,
            (SELECT status FROM installed_devices WHERE id = $2) AS device_status
       FROM visit_task_results WHERE visit_task_id = $1`, [redoAttempt, redoDevice],
  );
  assert.deepEqual(rows, { total: 2, active: 1, device_status: 'delivered' });
  // D6: finishing recomputes completion — the survey guard applies too.
  await expectConflict(() => finishVisitEditSession(db, redoVisit, user, () => true), /استبيان/);
  await db.query("INSERT INTO visit_surveys(field_visit_id, is_skipped, skip_reason) VALUES ($1, true, 'probe')", [redoVisit]);
  const finished = await finishVisitEditSession(db, redoVisit, user, () => true);
  assert.ok(finished.editSessionId);
  // The second result can be reverted on its own.
  const second = await revertInVisit('تصحيح ثانٍ');
  assert.equal(second.visitTaskResultId, redone.visitTaskResultId);
  console.log('PostgreSQL: visit result revert (window, closed, permission, blocker), edit session, redo as a new row and second revert passed');

  // A partial visit collection: money reversed, follow-up cancelled, task back in the visit.
  await db.query('SET LOCAL session_replication_role = replica');
  const vcContract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type, payment_type, installments_count, final_price)
     VALUES ($1,$2,'active','direct','installments',1,1000) RETURNING id`, [client, branch],
  );
  const vcInstallment = await id(
    `INSERT INTO contract_installments(contract_id, installment_number, due_date, amount_syp, remaining_balance, confirmed)
     VALUES ($1,1,CURRENT_DATE,1000,1000,true) RETURNING id`, [vcContract],
  );
  const vcTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, installment_id)
     VALUES ($1,$2,'installment_collection','collection','in_execution',$3,$4) RETURNING id`, [client, branch, vcContract, vcInstallment],
  );
  const vcVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status, scheduled_date)
     VALUES ('service','service',$1,$2,'in_progress','2026-11-29') RETURNING id`, [branch, client],
  );
  const vcAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'installment_collection','service','in_progress') RETURNING id`, [vcVisit, vcTask],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  const vcBody: InstallmentCollectionResultBody = {
    final_decision: 'paid_partial', paid_amount_syp: 400, payment_method: 'cash',
    partial_payment_reason_id: reason, next_expected_date: '2030-01-01', next_priority: 'medium',
  };
  const vcResult = await applyInstallmentCollectionResult(vcAttempt, vcBody, user, db);
  assert.ok(vcResult.createdFollowupTaskId);
  await db.query("UPDATE field_visits SET status = 'completed', completed_at = NOW() WHERE id = $1", [vcVisit]);
  const vcReverted = await revertVisitTaskResult(db, vcVisit, vcAttempt, 'المبلغ سُجّل خطأ', user, () => true);
  assert.equal(vcReverted.visitTaskResultId, vcResult.visitTaskResultId);
  const { rows: [vcAfter] } = await db.query(
    `SELECT i.remaining_balance::int AS remaining, ot.status AS task_status, vt.status AS attempt_status,
            fu.status AS followup_status, r.reverted_at IS NOT NULL AS stamped,
            (SELECT COALESCE(SUM(CASE WHEN kind = 'payment' THEN amount_syp ELSE -amount_syp END), 0)::int
               FROM financial_movements WHERE source_type = 'contract_payment' AND contract_id = $5) AS ledger_net
       FROM contract_installments i, open_tasks ot, visit_tasks vt, open_tasks fu, visit_task_results r
      WHERE i.id = $1 AND ot.id = $2 AND vt.id = $3 AND fu.id = $4 AND r.id = $6`,
    [vcInstallment, vcTask, vcAttempt, vcResult.createdFollowupTaskId, vcContract, vcResult.visitTaskResultId],
  );
  assert.deepEqual(vcAfter, {
    remaining: 1000, task_status: 'in_execution', attempt_status: 'in_progress',
    followup_status: 'cancelled', stamped: true, ledger_net: 0,
  });
  const vcRedo = await applyInstallmentCollectionResult(vcAttempt, { ...vcBody, paid_amount_syp: 500 }, user, db);
  const { rows: [vcRedone] } = await db.query(
    'SELECT remaining_balance::int AS remaining FROM contract_installments WHERE id = $1', [vcInstallment],
  );
  assert.notEqual(vcRedo.visitTaskResultId, vcResult.visitTaskResultId);
  assert.equal(vcRedone.remaining, 500);
  // Phase 2 (2026-12-02): the correction form carries the collection as recorded, notes only open.
  const vcForm = await describeResultCorrection(db, vcTask, Number(vcRedo.visitTaskResultId), { visit: () => true, office: () => false });
  assert.deepEqual(vcForm.fields.map(field => field.key), ['notes']);
  const vcSaved = vcForm.saved!;
  assert.deepEqual(
    { decision: vcSaved.decision, before: vcSaved.amountBeforeSyp, paid: vcSaved.paidAmountSyp, next: vcSaved.nextExpectedDate,
      priority: vcSaved.nextPriority, hasReason: vcSaved.reasonLabel != null },
    { decision: 'paid_partial', before: 1000, paid: 500, next: '2030-01-01', priority: 'medium', hasReason: true },
  );
  assert.deepEqual(vcSaved.payments.map(payment => [payment.category, payment.instrument, payment.currency, payment.amountSyp]),
    [['hand', 'cash', 'syp', 500]]);
  console.log('PostgreSQL: visit collection revert (refund, ledger nets to zero, follow-up cancelled), redo and the recorded result for correction passed');

  // ── DEC-023 D1/D2: the chain delivery → installation → activation in one visit ──
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query(`INSERT INTO task_type_config
    (task_type, task_family, arabic_label, scheduling_pattern, window_basis, planning_window_days,
     contract_required, allow_multiple, has_due_date, display_order, location_basis, contact_target_visit_type)
    VALUES ('device_activation', 'delivery', 'Test activation', 'short_window', 'due_date', 3, true, false, true, 5, 'contract', 'service'),
           ('periodic_maintenance', 'maintenance', 'Test periodic', 'long_window', 'due_date', 30, true, false, true, 8, 'contract', 'service')
    ON CONFLICT DO NOTHING`);
  const chainGeo = await id("INSERT INTO geo_units(name, level) VALUES ('Probe area', 3) RETURNING id");
  const chainContract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`, [client, branch],
  );
  const chainDevice = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status) VALUES ($1,$2,$3,'pending_delivery') RETURNING id`,
    [chainContract, client, branch],
  );
  await db.query(`INSERT INTO device_possession_log(device_id, holder_type, reason) VALUES ($1,'warehouse','sale_delivery')`, [chainDevice]);
  const chainWarranty = await id(
    `INSERT INTO device_warranties(device_id, warranty_type, status, months) VALUES ($1,'contract','pending',12) RETURNING id`, [chainDevice],
  );
  const chainVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status) VALUES ('service','service',$1,$2,'in_progress') RETURNING id`,
    [branch, client],
  );
  const chainDeliveryTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id, delivery_address)
     VALUES ($1,$2,'device_delivery','delivery','in_execution',$3,$4,'Test address') RETURNING id`, [client, branch, chainContract, chainDevice],
  );
  const chainDeliveryAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'device_delivery','service','in_progress') RETURNING id`, [chainVisit, chainDeliveryTask],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  const pullIntoVisit = async (taskId: number, taskType: string) => {
    await db.query("UPDATE open_tasks SET status = 'in_execution' WHERE id = $1", [taskId]);
    return id(
      `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status, added_via)
       VALUES ($1,$2,$3,'service','in_progress','pull') RETURNING id`, [chainVisit, taskId, taskType],
    );
  };
  const chainDelivered = await applyDeviceDeliveryResult(chainDeliveryAttempt, {
    final_decision: 'delivered_successfully', actual_delivery_date: '2026-11-29', delivery_address: 'Test address',
    after_delivery_action: 'create_installation_task', installation_address_same_as_delivery: true,
    installation_required_date: '2026-12-01', customer_acknowledged: true,
  }, user, db);
  const installationTask = Number(chainDelivered.createdInstallationTaskId);
  const installationAttempt = await pullIntoVisit(installationTask, 'device_installation');
  const installed = await applyDeviceInstallationResult(installationAttempt, {
    final_decision: 'installed_successfully', activation_due_date: '2026-12-02',
    final_installation_geo_unit_id: chainGeo, final_installation_address_text: 'Probe address',
    customer_acknowledged: true, receiver_name: 'Probe', receiver_signature: 'sig',
    parts: [{ part_name: 'Probe filter', quantity: 1, unit_price: 3000, placement_state: 'installed' }],
    installation_payment: { total_parts_amount: 3000, total_paid_syp: 3000 },
  } as any, user, db);
  const activationTask = Number(installed.createdActivationTaskId);
  const activationAttempt = await pullIntoVisit(activationTask, 'device_activation');
  const activated = await applyDeviceActivationResult(activationAttempt, {
    final_decision: 'activated_successfully', customer_trained: true,
  } as any, user, db);
  const periodicTask = activated.firstPeriodicMaintenanceTask?.createdTaskId ?? null;
  const { rows: [{ activated_warranty }] } = await db.query(
    'SELECT status AS activated_warranty FROM device_warranties WHERE id = $1', [chainWarranty],
  );
  assert.equal(activated_warranty, 'active');
  await db.query("UPDATE field_visits SET status = 'completed', completed_at = NOW() WHERE id = $1", [chainVisit]);

  // D2: the system finds the chain; newest first.
  const chain = await loadRevertChain(db, chainVisit, chainDeliveryAttempt);
  assert.deepEqual(chain.map(link => link.taskType), ['device_activation', 'device_installation', 'device_delivery']);
  // Reverting the middle link alone would leave activation standing → it is part of its chain.
  assert.deepEqual((await loadRevertChain(db, chainVisit, installationAttempt)).map(link => link.taskType),
    ['device_activation', 'device_installation']);

  const chainReverted = await revertVisitTaskResult(db, chainVisit, chainDeliveryAttempt, 'تصحيح السلسلة', user, () => true);
  assert.equal(chainReverted.chain.length, 3);
  const { rows: [chainAfter] } = await db.query(
    `SELECT d.status AS device_status, d.activated_at, d.installation_geo_unit_id,
            w.status AS warranty_status, w.activated_at AS warranty_activated,
            (SELECT status FROM open_tasks WHERE id = $2) AS installation_task,
            (SELECT status FROM open_tasks WHERE id = $3) AS activation_task,
            (SELECT status FROM visit_tasks WHERE id = $4) AS installation_attempt,
            (SELECT status FROM visit_tasks WHERE id = $5) AS activation_attempt,
            (SELECT status FROM visit_tasks WHERE id = $6) AS delivery_attempt,
            (SELECT count(*)::int FROM device_installed_parts WHERE device_id = d.id) AS parts,
            (SELECT COALESCE(SUM(CASE WHEN kind IN ('charge') THEN amount_syp WHEN kind = 'discount' THEN -amount_syp ELSE 0 END), 0)::int
               FROM financial_movements WHERE source_type = 'installation' AND source_id = $2) AS charge_net,
            (SELECT COALESCE(SUM(CASE WHEN kind = 'payment' THEN amount_syp WHEN kind = 'refund' THEN -amount_syp ELSE 0 END), 0)::int
               FROM financial_movements WHERE source_type = 'installation' AND source_id = $2) AS payment_net,
            (SELECT count(*)::int FROM visit_task_results r JOIN visit_tasks vt ON vt.id = r.visit_task_id
              WHERE vt.field_visit_id = $7 AND r.reverted_at IS NULL) AS active_results
       FROM installed_devices d JOIN device_warranties w ON w.device_id = d.id
      WHERE d.id = $1 AND w.id = $8`,
    [chainDevice, installationTask, activationTask, installationAttempt, activationAttempt, chainDeliveryAttempt, chainVisit, chainWarranty],
  );
  assert.deepEqual(chainAfter, {
    device_status: 'pending_delivery', activated_at: null, installation_geo_unit_id: null,
    warranty_status: 'pending', warranty_activated: null,
    installation_task: 'cancelled', activation_task: 'cancelled',
    installation_attempt: 'cancelled', activation_attempt: 'cancelled', delivery_attempt: 'in_progress',
    parts: 0, charge_net: 0, payment_net: 0, active_results: 0,
  });
  if (periodicTask != null) {
    const { rows: [{ status: periodicStatus }] } = await db.query('SELECT status FROM open_tasks WHERE id = $1', [periodicTask]);
    assert.equal(periodicStatus, 'cancelled');
  }
  // The released tasks no longer hold the visit: only the delivery waits.
  await expectConflict(() => finishVisitEditSession(db, chainVisit, user, () => true), /المهمة المتبقية/);
  console.log(`PostgreSQL: chain delivery → installation → activation found from journals and reverted newest first (periodic task ${periodicTask ?? 'not generated'}) passed`);

  // ── DEC-023 D3: a result in ANOTHER visit built on this one blocks, and is named ──
  await db.query('SET LOCAL session_replication_role = replica');
  const d3Contract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`, [client, branch],
  );
  const d3Device = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status) VALUES ($1,$2,$3,'pending_delivery') RETURNING id`,
    [d3Contract, client, branch],
  );
  await db.query(`INSERT INTO device_possession_log(device_id, holder_type, reason) VALUES ($1,'warehouse','sale_delivery')`, [d3Device]);
  const visitA = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status) VALUES ('service','service',$1,$2,'in_progress') RETURNING id`,
    [branch, client],
  );
  const visitB = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status) VALUES ('service','service',$1,$2,'in_progress') RETURNING id`,
    [branch, client],
  );
  const d3DeliveryTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id, delivery_address)
     VALUES ($1,$2,'device_delivery','delivery','in_execution',$3,$4,'Test address') RETURNING id`, [client, branch, d3Contract, d3Device],
  );
  const d3DeliveryAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'device_delivery','service','in_progress') RETURNING id`, [visitA, d3DeliveryTask],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  const d3Delivered = await applyDeviceDeliveryResult(d3DeliveryAttempt, {
    final_decision: 'delivered_successfully', actual_delivery_date: '2026-11-29', delivery_address: 'Test address',
    after_delivery_action: 'create_installation_task', installation_address_same_as_delivery: true,
    installation_required_date: '2026-12-01', customer_acknowledged: true,
  }, user, db);
  await db.query("UPDATE field_visits SET status = 'completed', completed_at = NOW() WHERE id = $1", [visitA]);
  // The installation it created is carried out in visit B.
  const d3InstallationTask = Number(d3Delivered.createdInstallationTaskId);
  await db.query("UPDATE open_tasks SET status = 'in_execution' WHERE id = $1", [d3InstallationTask]);
  const d3InstallationAttempt = await id(
    `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
     VALUES ($1,$2,'device_installation','service','in_progress') RETURNING id`, [visitB, d3InstallationTask],
  );
  await applyDeviceInstallationResult(d3InstallationAttempt, {
    final_decision: 'installed_successfully', activation_due_date: '2026-12-02',
    final_installation_geo_unit_id: chainGeo, final_installation_address_text: 'Probe address',
    customer_acknowledged: true, receiver_name: 'Probe', receiver_signature: 'sig',
  } as any, user, db);

  // The chain stays inside visit A: the installation of visit B is not part of it.
  assert.deepEqual((await loadRevertChain(db, visitA, d3DeliveryAttempt)).map(link => link.taskType), ['device_delivery']);
  await expectConflict(
    () => revertVisitTaskResult(db, visitA, d3DeliveryAttempt, 'تصحيح', user, () => true),
    new RegExp(`«Test installation» نُفّذت في الزيارة #${visitB} بعد هذه النتيجة`),
  );
  // Once visit B's installation is reverted, the installation task still sits in visit B → still blocked, named.
  await db.query("UPDATE field_visits SET status = 'completed', completed_at = NOW() WHERE id = $1", [visitB]);
  await revertVisitTaskResult(db, visitB, d3InstallationAttempt, 'تصحيح التركيب', user, () => true);
  await expectConflict(
    () => revertVisitTaskResult(db, visitA, d3DeliveryAttempt, 'تصحيح', user, () => true),
    new RegExp(`مهمة التركيب #${d3InstallationTask} دخلت الزيارة #${visitB}`),
  );
  console.log('PostgreSQL: D3 — a later result in another visit blocks with its name and visit; the chain stays inside the visit passed');

  // ── DEC-027 D8: activation confirmed from the customer, and its revert ──────
  await db.query('SET LOCAL session_replication_role = replica');
  const selfContract = await id(
    `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`, [client, branch],
  );
  const selfDevice = await id(
    `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status, installation_date)
     VALUES ($1,$2,$3,'installed', CURRENT_DATE - 10) RETURNING id`, [selfContract, client, branch],
  );
  const selfWarranty = await id(
    `INSERT INTO device_warranties(device_id, warranty_type, status, months) VALUES ($1,'contract','pending',12) RETURNING id`, [selfDevice],
  );
  const selfTask = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, contract_id, device_id)
     VALUES ($1,$2,'device_activation','delivery','open',$3,$4) RETURNING id`, [client, branch, selfContract, selfDevice],
  );
  await db.query('SET LOCAL session_replication_role = origin');
  const { rows: [{ stated, too_early, tomorrow }] } = await db.query(
    `SELECT (CURRENT_DATE - 3)::text AS stated, (CURRENT_DATE - 11)::text AS too_early, (CURRENT_DATE + 1)::text AS tomorrow`,
  );
  const selfContext = { openTaskId: selfTask, submissionKey: randomUUID(), authorizeBranch: (b: number) => b === branch };
  await db.query('SAVEPOINT self_refusals');
  await assert.rejects(applyCustomerSelfActivationResult(selfContext, { activation_date: tomorrow }, user, db), { status: 400 });
  await assert.rejects(applyCustomerSelfActivationResult(selfContext, { activation_date: too_early }, user, db), { status: 400 });
  await assert.rejects(applyCustomerSelfActivationResult(selfContext, { activation_date: '' }, user, db), { status: 400 });
  await assert.rejects(applyCustomerSelfActivationResult({ ...selfContext, authorizeBranch: () => false }, { activation_date: stated }, user, db), { status: 403 });
  await db.query('ROLLBACK TO SAVEPOINT self_refusals');

  const selfDone = await applyCustomerSelfActivationResult(selfContext, { activation_date: stated, closing_notes: 'اتصال هاتفي' }, user, db);
  assert.equal(selfDone.activationDate, stated);
  assert.deepEqual(await applyCustomerSelfActivationResult(selfContext, { activation_date: stated }, user, db), selfDone);
  const { rows: [selfState] } = await db.query(
    `SELECT d.status AS device_status, d.activated_at::date::text AS activated_on,
            w.status AS warranty_status, w.start_date::text AS warranty_start, w.end_date::text AS warranty_end,
            ot.status AS task_status, r.execution_channel, r.final_decision,
            (SELECT (to_char((CURRENT_DATE - 3) + interval '12 months', 'YYYY-MM-DD'))) AS expected_end
       FROM installed_devices d JOIN device_warranties w ON w.device_id = d.id
       JOIN open_tasks ot ON ot.id = $3
       JOIN visit_task_results r ON r.id = $4
      WHERE d.id = $1 AND w.id = $2`,
    [selfDevice, selfWarranty, selfTask, selfDone.visitTaskResultId],
  );
  assert.deepEqual({ ...selfState, expected_end: undefined }, {
    device_status: 'active', activated_on: stated, warranty_status: 'active', warranty_start: stated,
    warranty_end: selfState.expected_end, task_status: 'completed', execution_channel: 'customer_self',
    final_decision: 'activated_successfully', expected_end: undefined,
  });
  // A device already active cannot be activated again.
  await db.query('SAVEPOINT self_again');
  await db.query("UPDATE open_tasks SET status = 'open' WHERE id = $1", [selfTask]);
  await assert.rejects(applyCustomerSelfActivationResult({ ...selfContext, submissionKey: randomUUID() }, { activation_date: stated }, user, db), { status: 409 });
  await db.query('ROLLBACK TO SAVEPOINT self_again');

  const selfReverted = await reverseVisitDeviceActivation(db, selfTask, {
    resultId: selfDone.visitTaskResultId, authorizeBranch: (b: number) => b === branch,
  }, 'التاريخ سُجّل خطأ', user);
  assert.equal(selfReverted.openTaskStatus, 'open');
  const { rows: [selfAfter] } = await db.query(
    `SELECT d.status AS device_status, d.activated_at, w.status AS warranty_status, w.start_date,
            r.reverted_at IS NOT NULL AS stamped,
            (SELECT status FROM open_tasks WHERE id = $4) AS periodic_status
       FROM installed_devices d JOIN device_warranties w ON w.device_id = d.id
       JOIN visit_task_results r ON r.id = $3
      WHERE d.id = $1 AND w.id = $2`,
    [selfDevice, selfWarranty, selfDone.visitTaskResultId, selfDone.firstPeriodicMaintenanceTaskId],
  );
  assert.deepEqual(selfAfter, {
    device_status: 'installed', activated_at: null, warranty_status: 'pending', start_date: null, stamped: true,
    periodic_status: selfDone.firstPeriodicMaintenanceTaskId == null ? null : 'cancelled',
  });
  await assert.rejects(reverseVisitDeviceActivation(db, selfTask, {
    resultId: selfDone.visitTaskResultId, authorizeBranch: () => true,
  }, 'مرة ثانية', user), { status: 409 });
  // After the revert the employee records the right date as a new result.
  const selfRedo = await applyCustomerSelfActivationResult({ ...selfContext, submissionKey: randomUUID() }, { activation_date: stated }, user, db);
  assert.notEqual(selfRedo.visitTaskResultId, selfDone.visitTaskResultId);
  const officeOnly = { visit: () => false, office: () => true };
  const selfForm = await describeResultCorrection(db, selfTask, Number(selfRedo.visitTaskResultId), officeOnly);
  assert.equal(selfForm.allowed, true);
  assert.equal(selfForm.reading, null);
  assert.equal((selfForm.saved as any).decision, 'activated_successfully');
  await assert.rejects(correctTaskResult(db, {
    openTaskId: selfTask, resultId: Number(selfRedo.visitTaskResultId), userId: user, reason: 'x',
    changes: { notes: 'y' }, authorizer: { visit: () => true, office: () => false },
  }), { status: 403 });
  await correctTaskResult(db, {
    openTaskId: selfTask, resultId: Number(selfRedo.visitTaskResultId), userId: user, reason: 'ملاحظة المكتب',
    changes: { notes: 'أكد الزبون بالهاتف' }, authorizer: officeOnly,
  });
  const { rows: [selfCorrected] } = await db.query(
    `SELECT r.closing_notes, (SELECT count(*)::int FROM task_activity_log WHERE task_id = $2 AND event_type = 'result_corrected') AS events
       FROM visit_task_results r WHERE r.id = $1`, [selfRedo.visitTaskResultId, selfTask],
  );
  assert.deepEqual(selfCorrected, { closing_notes: 'أكد الزبون بالهاتف', events: 1 });
  console.log(`PostgreSQL: customer-self activation (date rules, branch, resend, warranty from the stated date, periodic task ${selfDone.firstPeriodicMaintenanceTaskId ?? 'not generated'}), revert and redo passed`);

  // ── DEC-023: device stages (checkup, disconnection, retrieval, return, transfer) ──
  await db.query('SET LOCAL session_replication_role = replica');
  for (const [type, family] of [['device_checkup', 'service'], ['device_disconnection', 'service'], ['device_retrieval', 'service'],
    ['device_return', 'service'], ['device_transfer', 'service']]) {
    await db.query(`INSERT INTO task_type_config
      (task_type, task_family, arabic_label, scheduling_pattern, window_basis, planning_window_days,
       contract_required, allow_multiple, has_due_date, display_order, location_basis, contact_target_visit_type)
      VALUES ($1, $2, $1, 'short_window', 'due_date', 3, false, true, true, 9, 'device', 'service') ON CONFLICT DO NOTHING`, [type, family]);
  }
  const otherClient = await id(
    "INSERT INTO clients(name, mobile, branch_id) VALUES ('Stage target', '0999000088', $1) RETURNING id", [branch],
  );
  const stageVisit = await id(
    `INSERT INTO field_visits(visit_type, visit_family, branch_id, client_id, status) VALUES ('service','service',$1,$2,'in_progress') RETURNING id`,
    [branch, client],
  );
  const newDevice = async (status: string) => {
    const contract = await id(
      `INSERT INTO contracts (customer_id, branch_id, status, sale_type) VALUES ($1,$2,'active','direct') RETURNING id`, [client, branch],
    );
    const deviceId = await id(
      `INSERT INTO installed_devices(contract_id, customer_id, branch_id, status, activated_at, installation_geo_unit_id, installation_address_text)
       VALUES ($1,$2,$3,$4, NOW() - interval '30 days', $5, 'Old address') RETURNING id`, [contract, client, branch, status, chainGeo],
    );
    await db.query(`INSERT INTO device_possession_log(device_id, holder_type, holder_id, reason) VALUES ($1,'customer',$2,'sale_delivery')`,
      [deviceId, client]);
    return deviceId;
  };
  const stageTask = async (deviceId: number, type: string, extra: Record<string, unknown> = {}) => {
    const columns = Object.keys(extra);
    const taskId = await id(
      `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, device_id${columns.map(c => ', ' + c).join('')})
       VALUES ($1,$2,$3,'service','in_execution',$4${columns.map((_, i) => ', $' + (i + 5)).join('')}) RETURNING id`,
      [client, branch, type, deviceId, ...Object.values(extra)],
    );
    const attempt = await id(
      `INSERT INTO visit_tasks(field_visit_id, source_open_task_id, task_type, task_family, status)
       VALUES ($1,$2,$3,'service','in_progress') RETURNING id`, [stageVisit, taskId, type],
    );
    return { taskId, attempt };
  };
  const disconnect = (attempt: number) => applyDeviceDisconnectionResult(attempt, {
    final_decision: 'disconnected_successfully', water_disconnected: true, customer_acknowledged: true,
  } as any, user, db);

  // Device A: disconnection, then a replacement retrieval in the same visit.
  const deviceA = await newDevice('active');
  const warrantyA = await id(
    `INSERT INTO device_warranties(device_id, warranty_type, status, months, activated_at, start_date)
     VALUES ($1,'contract','active',12, NOW() - interval '30 days', CURRENT_DATE - 30) RETURNING id`, [deviceA],
  );
  const sideTaskA = await id(
    `INSERT INTO open_tasks(client_id, branch_id, task_type, task_family, status, device_id)
     VALUES ($1,$2,'device_checkup','service','open',$3) RETURNING id`, [client, branch, deviceA],
  );
  const disconnectA = await stageTask(deviceA, 'device_disconnection');
  const retrieveA = await stageTask(deviceA, 'device_retrieval', { retrieval_purpose: 'replacement', service_branch_id: branch });
  // Device B: disconnection, maintenance retrieval, return.
  const deviceB = await newDevice('active');
  const disconnectB = await stageTask(deviceB, 'device_disconnection');
  const retrieveB = await stageTask(deviceB, 'device_retrieval', { retrieval_purpose: 'maintenance', service_branch_id: branch });
  const returnB = await stageTask(deviceB, 'device_return');
  // Device C: disconnection, transfer to a new address for the same customer.
  const deviceC = await newDevice('active');
  const disconnectC = await stageTask(deviceC, 'device_disconnection');
  const transferC = await stageTask(deviceC, 'device_transfer', {
    transfer_kind: 'same_customer_new_address', planned_transfer_geo_unit_id: chainGeo, planned_transfer_address_text: 'New address',
  });
  // Device D: transfer of ownership to another customer.
  const deviceD = await newDevice('active');
  const disconnectD = await stageTask(deviceD, 'device_disconnection');
  const transferD = await stageTask(deviceD, 'device_transfer', {
    transfer_kind: 'another_customer', target_client_id: otherClient,
    planned_transfer_geo_unit_id: chainGeo, planned_transfer_address_text: 'Other address',
  });
  // Device E: checkup.
  const deviceE = await newDevice('active');
  const checkE = await stageTask(deviceE, 'device_checkup');
  await db.query('SET LOCAL session_replication_role = origin');

  await disconnect(disconnectA.attempt);
  await applyDeviceRetrievalResult(retrieveA.attempt, { final_decision: 'retrieved_successfully', customer_acknowledged: true } as any, user, db);
  await disconnect(disconnectB.attempt);
  await applyDeviceRetrievalResult(retrieveB.attempt, { final_decision: 'retrieved_successfully', customer_acknowledged: true } as any, user, db);
  const returned = await applyDeviceReturnResult(returnB.attempt, {
    final_decision: 'returned_successfully', customer_acknowledged: true, technical_notes: 'رُكّب في الورشة',
  } as any, user, db);
  const { rows: [returnNotes] } = await db.query(
    'SELECT closing_notes FROM visit_task_results WHERE id = $1', [returned.visitTaskResultId],
  );
  assert.equal(returnNotes.closing_notes, 'رُكّب في الورشة', 'the return note is the result note too');
  await disconnect(disconnectC.attempt);
  const transferred = await applyDeviceTransferResult(transferC.attempt, {
    final_decision: 'transferred_successfully', customer_acknowledged: true, technical_notes: 'نُقل للعنوان الجديد',
  } as any, user, db);
  const { rows: [transferNotes] } = await db.query(
    'SELECT closing_notes FROM visit_task_results WHERE id = $1', [transferred.visitTaskResultId],
  );
  assert.equal(transferNotes.closing_notes, 'نُقل للعنوان الجديد', 'the transfer note is the result note too');
  await disconnect(disconnectD.attempt);
  await applyDeviceTransferResult(transferD.attempt, {
    final_decision: 'transferred_successfully', customer_acknowledged: true, target_customer_acknowledged: true,
  } as any, user, db);
  const checked = await applyDeviceCheckupResult(checkE.attempt, {
    final_decision: 'checked_successfully', technical_state: { waterSourceTds: 180 },
  } as any, user, db);
  const { rows: [afterResults] } = await db.query(
    `SELECT (SELECT status FROM installed_devices WHERE id = $1) AS a, (SELECT status FROM device_warranties WHERE id = $2) AS wa,
            (SELECT status FROM open_tasks WHERE id = $3) AS side_a, (SELECT status FROM installed_devices WHERE id = $4) AS b,
            (SELECT installation_address_text FROM installed_devices WHERE id = $5) AS c_address,
            (SELECT count(*)::int FROM device_technical_states WHERE installed_device_id = $6) AS e_states`,
    [deviceA, warrantyA, sideTaskA, deviceB, deviceC, deviceE],
  );
  assert.deepEqual(afterResults, { a: 'retrieved', wa: 'cancelled', side_a: 'cancelled', b: 'delivered', c_address: 'New address', e_states: 1 });
  await db.query("UPDATE field_visits SET status = 'completed', completed_at = NOW() WHERE id = $1", [stageVisit]);
  const revertStage = (attempt: number, reason = 'تصحيح المرحلة') => revertVisitTaskResult(db, stageVisit, attempt, reason, user, () => true);

  // A: the disconnection cannot go before the retrieval built on it (the device moved on).
  await expectConflict(() => revertStage(disconnectA.attempt), /تغيّر الجهاز منذ الفك/);
  await revertStage(retrieveA.attempt);
  const { rows: [aBack] } = await db.query(
    `SELECT d.status, w.status AS warranty, w.cancellation_reason,
            (SELECT status FROM open_tasks WHERE id = $3) AS side_task,
            (SELECT holder_type FROM device_possession_log WHERE device_id = d.id AND end_at IS NULL) AS holder
       FROM installed_devices d JOIN device_warranties w ON w.id = $2 WHERE d.id = $1`,
    [deviceA, warrantyA, sideTaskA],
  );
  assert.deepEqual(aBack, { status: 'out_of_service', warranty: 'active', cancellation_reason: null, side_task: 'open', holder: 'customer' });
  await revertStage(disconnectA.attempt);
  const { rows: [{ status: aActive }] } = await db.query('SELECT status FROM installed_devices WHERE id = $1', [deviceA]);
  assert.equal(aActive, 'active');

  // B: return reverted → back in the workshop.
  await revertStage(returnB.attempt);
  const { rows: [{ status: bWorkshop }] } = await db.query('SELECT status FROM installed_devices WHERE id = $1', [deviceB]);
  assert.equal(bWorkshop, 'in_workshop');

  // C: transfer to a new address reverted → old address, out of service again.
  await revertStage(transferC.attempt);
  const { rows: [cBack] } = await db.query(
    'SELECT status, installation_address_text AS address FROM installed_devices WHERE id = $1', [deviceC],
  );
  assert.deepEqual(cBack, { status: 'out_of_service', address: 'Old address' });

  // D: transfer of ownership is refused, with the reason.
  await expectConflict(() => revertStage(transferD.attempt), /نقل الملكية/);

  // D17: the checkup reading is corrected in place, on the row this result created.
  const visitOnly = { visit: () => true, office: () => false };
  const checkForm = await describeResultCorrection(db, checkE.taskId, Number(checked.visitTaskResultId), visitOnly);
  // One note in the checkup window: the result notes and technical_notes are one field.
  assert.deepEqual(checkForm.fields.map(field => field.key), ['notes']);
  assert.equal(checkForm.reading?.values.waterSourceTds, '180');
  // Phase 2: every type returns its result as recorded (decision, detail row, journal).
  const checkSaved = checkForm.saved as any;
  assert.equal(checkSaved.decision, 'checked_successfully');
  assert.equal(Number(checkSaved.detail.technical_state_id), checkForm.reading?.id);
  assert.equal(checkSaved.journal?.technicalStateId, checkForm.reading?.id);
  await assert.rejects(correctTaskResult(db, {
    openTaskId: checkE.taskId, resultId: Number(checked.visitTaskResultId), userId: user, reason: 'x',
    changes: {}, reading: { notAColumn: 1 }, authorizer: visitOnly,
  }), { status: 400 });
  await correctTaskResult(db, {
    openTaskId: checkE.taskId, resultId: Number(checked.visitTaskResultId), userId: user, reason: 'رقم مقلوب',
    changes: { notes: 'فحص سليم' }, reading: { waterSourceTds: 810 }, authorizer: visitOnly,
  });
  const { rows: [checkCorrected] } = await db.query(
    `SELECT (SELECT water_source_tds::int FROM device_technical_states WHERE id = $1) AS tds,
            (SELECT technical_notes FROM visit_task_device_checkup_results WHERE visit_task_result_id = $2) AS notes,
            (SELECT count(*)::int FROM device_technical_states WHERE installed_device_id = $3) AS readings,
            (SELECT count(*)::int FROM task_activity_log WHERE task_id = $4 AND event_type = 'result_corrected') AS events`,
    [checkForm.reading?.id, checked.visitTaskResultId, deviceE, checkE.taskId],
  );
  assert.deepEqual(checkCorrected, { tds: 810, notes: 'فحص سليم', readings: 1, events: 2 });

  // E: checkup reverted → the task waits again; the reading stays, marked void (CHECK + D5, migr 519).
  await revertStage(checkE.attempt);
  const { rows: [eBack] } = await db.query(
    `SELECT (SELECT status FROM visit_tasks WHERE id = $1) AS attempt,
            (SELECT count(*)::int FROM device_technical_states WHERE installed_device_id = $2) AS states,
            (SELECT count(*)::int FROM device_technical_states WHERE installed_device_id = $2 AND voided_at IS NOT NULL
               AND void_operation_id IS NOT NULL) AS voided`, [checkE.attempt, deviceE],
  );
  assert.deepEqual(eBack, { attempt: 'in_progress', states: 1, voided: 1 });
  assert.ok(checked.visitTaskResultId);
  console.log('PostgreSQL: device stages — disconnection, retrieval (warranty, possession, cancelled task restored), return, address transfer and checkup reading corrected (D17) then reverted (reading marked void); ownership transfer refused passed');
  await db.query('ROLLBACK');
  // Owner decision 2026-12-02: revert / correction reasons come from lists (migr 521).
  await db.query(readFileSync('migrations/521_result_reason_lists.sql', 'utf8'));
  await db.query(readFileSync('migrations/522_demo_offer_extension_reason.sql', 'utf8'));
  // Owner decision 2026-12-03: the maintenance attempt journal (migr 523).
  const { rows: [has523] } = await db.query("SELECT to_regclass('public.maintenance_attempt_snapshots') IS NOT NULL AS ok");
  if (!has523.ok) await db.query(readFileSync('migrations/523_maintenance_attempt_snapshots.sql', 'utf8'));
  await verifyOfficeCollectionHttp(db);
  await verifyVisitEditHttp(db);
  await verifyMaintenanceEditHttp(db);
} finally {
  try {
    await db.query('ROLLBACK');
  } finally {
    db.release();
    await pool.end();
    await appPool.end();
  }
}

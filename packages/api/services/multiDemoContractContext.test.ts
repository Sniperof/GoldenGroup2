import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { AuthContext } from '@golden-crm/shared';
import {
  ContractCreationContextError,
  contractCreationContextErrorBody,
  loadContractCreationContext,
} from './contractCreationContextService.js';
import { activeSameTypeTaskMessage, findActiveSameTypeTask } from './activeSameTypeTask.js';

// DEF-050: a visit holding two device demos (one pulled in, or the same demo
// booked then pulled again) must still let the demo with an accepted offer
// become a contract; and a second demo cannot be created while the first one's
// visit is still running.

const authContext: AuthContext = {
  userId: 7,
  roleId: 2,
  isSuperAdmin: false,
  actingBranchId: 6,
  allowedBranchIds: [6],
  grants: [{ permission: 'contracts.create', scope: 'BRANCH' }],
};

const visitRow = {
  id: 501, branch_id: 6, client_id: 901, status: 'in_progress',
  team_responsible_user_id: 7, team_snapshot: { supervisorEmployeeId: 31 },
  reassigned_supervisor_id: null, reassigned_technician_id: null, reassigned_trainee_id: null,
  client_name: 'زبون تجريبي', client_mobile: '0999000000', client_referrers: [],
};

const rejectedDemo = { visit_task_id: 601, source_open_task_id: 701, visit_task_status: 'completed', final_decision: 'offer_presented' };
const acceptedDemo = { visit_task_id: 602, source_open_task_id: 702, visit_task_status: 'completed', final_decision: 'offer_presented' };
const rescheduledDemo = { visit_task_id: 603, source_open_task_id: 703, visit_task_status: 'completed', final_decision: 'rescheduled' };

/** Open tasks that hold an accepted offer, keyed by open task id. */
function dbFixture(tasks: any[], acceptedOpenTaskIds: number[]) {
  return {
    async query(text: string, params?: unknown[]) {
      if (text.includes('FROM field_visits')) return { rows: [visitRow] };
      if (text.includes('FROM visit_tasks')) return { rows: tasks };
      if (text.includes('SELECT DISTINCT otpo.open_task_id')) {
        const ids = (params?.[0] as number[]) ?? [];
        return { rows: ids.filter(id => acceptedOpenTaskIds.includes(id)).map(id => ({ open_task_id: id })) };
      }
      if (text.includes('FROM open_task_pre_offers')) {
        return { rows: acceptedOpenTaskIds.includes(Number(params?.[0])) ? [{ id: 900 + Number(params?.[0]), contractId: null }] : [] };
      }
      if (text.includes("qualification_kind = 'linked'")) return { rows: [] };
      throw new Error(`Unexpected query: ${text}`);
    },
  };
}

test('two demos, one with an accepted offer: the context follows that demo', async () => {
  const context = await loadContractCreationContext(dbFixture([rejectedDemo, acceptedDemo], [702]), authContext, 31, 501);
  assert.equal(context.deviceDemoTask.visitTaskId, 602);
  assert.equal(context.deviceDemoTask.sourceOpenTaskId, 702);
  assert.deepEqual(context.contractDemoTaskIds, [602]);
});

test('the same demo booked (rescheduled) then pulled again is not blocked', async () => {
  const pulledAgain = { ...rescheduledDemo, visit_task_id: 604, final_decision: 'offer_presented' };
  const context = await loadContractCreationContext(dbFixture([rescheduledDemo, pulledAgain], [703]), authContext, 31, 501);
  assert.equal(context.deviceDemoTask.visitTaskId, 604);
});

test('two demos both with accepted offers: the caller must choose, and may', async () => {
  const db = dbFixture([rejectedDemo, acceptedDemo], [701, 702]);
  await assert.rejects(
    loadContractCreationContext(db, authContext, 31, 501),
    (error: unknown) => error instanceof ContractCreationContextError
      && error.code === 'DEVICE_DEMO_TASK_SELECTION_REQUIRED'
      && contractCreationContextErrorBody(error).visitTaskIds instanceof Array
      && JSON.stringify(contractCreationContextErrorBody(error).visitTaskIds) === '[601,602]',
  );
  const chosen = await loadContractCreationContext(db, authContext, 31, 501, 601);
  assert.equal(chosen.deviceDemoTask.visitTaskId, 601);
  assert.deepEqual(chosen.contractDemoTaskIds, [601, 602]);
});

test('a chosen task must belong to the visit and be eligible', async () => {
  const db = dbFixture([rejectedDemo, acceptedDemo], [702]);
  await assert.rejects(loadContractCreationContext(db, authContext, 31, 501, 999), { code: 'DEVICE_DEMO_TASK_NOT_IN_VISIT' });
  await assert.rejects(loadContractCreationContext(db, authContext, 31, 501, 601), { code: 'ACCEPTED_OFFER_REQUIRED' });
});

test('two demos with no accepted offer: no contract, with the usual reason', async () => {
  await assert.rejects(
    loadContractCreationContext(dbFixture([rejectedDemo, acceptedDemo], []), authContext, 31, 501),
    { code: 'ACCEPTED_OFFER_REQUIRED' },
  );
});

test('one-active-task rule: a done task counts while its visit has not ended', async () => {
  const db = (row: any) => ({ query: async () => ({ rows: row ? [row] : [] }) });
  assert.equal(await findActiveSameTypeTask(db(null), 1, 'device_demo'), null);
  assert.deepEqual(
    await findActiveSameTypeTask(db({ id: 91431, status: 'completed', open_visit_id: 529880 }), 1, 'device_demo'),
    { id: 91431, status: 'completed', openVisitId: 529880 },
  );
  const open = await findActiveSameTypeTask(db({ id: 5, status: 'open', open_visit_id: null }), 1, 'device_demo');
  assert.deepEqual(open, { id: 5, status: 'open', openVisitId: null });
  assert.match(
    activeSameTypeTaskMessage({ id: 91431, status: 'completed', openVisitId: 529880 }, 'لا يمكن'),
    /زيارتها #529880 لم تنتهِ ميدانياً/,
  );
});

test('both creation paths use the shared rule', () => {
  const openTasks = readFileSync(new URL('../routes/openTasks.ts', import.meta.url), 'utf8');
  const waterCheck = readFileSync(new URL('./serviceRequests/waterCheckHandoffService.ts', import.meta.url), 'utf8');
  assert.match(openTasks, /findActiveSameTypeTask\(pool, Number\(clientId\), String\(taskType\)\)/);
  assert.match(waterCheck, /findActiveSameTypeTask\(tx\.client, clientId, 'device_demo'\)/);
});

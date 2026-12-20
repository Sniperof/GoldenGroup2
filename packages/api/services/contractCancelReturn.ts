import type { PoolClient } from 'pg';

type Queryable = Pick<PoolClient, 'query'>;

/**
 * Cancelling a contract while its device is at the customer returns the device
 * to the company (04a-contract-cancellation-matrix: from delivered on, the
 * cancel opens a device_retrieval and the device is retrieved only after it).
 * The cancel itself stays immediate: the money is voided and collection stops
 * at once; only the device's way back is a field task.
 *
 * Statuses read before the cancel marks the device contract_cancelled. A
 * device not delivered yet never left the company; one in the workshop or
 * ready is already with it.
 */
export const DEVICE_AT_CUSTOMER_STATUSES = ['delivered', 'installed', 'active', 'faulty', 'out_of_service'] as const;

export function isDeviceAtCustomer(status: unknown): boolean {
  return (DEVICE_AT_CUSTOMER_STATUSES as readonly string[]).includes(String(status));
}

export const CONTRACT_CANCEL_RETURN_DUE_DAYS = 3;

export type ContractCancelReturnInput = {
  contractId: number;
  deviceId: number;
  /** Who holds the device now (the contract's customer unless transferred). */
  clientId: number;
  /** The device's own branch: the retrieval returns it there. */
  branchId: number;
  dueDate?: string;
};

/**
 * Opens the return retrieval for one device of a cancelled contract, unless a
 * retrieval is already open on it (a trial's «سحب جهاز التجربة» opens one
 * before the trial is cancelled). Returns the new task id, or null.
 */
export async function openContractCancelReturnRetrieval(
  db: Queryable,
  input: ContractCancelReturnInput,
  persistSnapshots: (db: Queryable, taskId: number, clientId: number, contractId: number, deviceId: number) => Promise<unknown>,
): Promise<number | null> {
  const { rows: open } = await db.query(
    `SELECT id FROM open_tasks
      WHERE task_type = 'device_retrieval' AND device_id = $1
        AND status NOT IN ('completed', 'closed', 'cancelled')
      LIMIT 1`,
    [input.deviceId],
  );
  if (open[0]) return null;

  const dueDate = input.dueDate
    ?? new Date(Date.now() + CONTRACT_CANCEL_RETURN_DUE_DAYS * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const { rows } = await db.query(
    `INSERT INTO open_tasks (
       client_id, branch_id, task_type, task_family, reason, status, due_date,
       source, origin, contract_id, device_id, creation_origin,
       retrieval_purpose, service_branch_id
     ) VALUES ($1, $2, 'device_retrieval', 'service', 'device_retrieval_contract_cancelled',
               'open', $3, 'system', 'system_trigger', $4, $5, 'system_trigger',
               'contract_cancel_return', $2)
     RETURNING id`,
    [input.clientId, input.branchId, dueDate, input.contractId, input.deviceId],
  );
  const taskId = Number(rows[0].id);
  await persistSnapshots(db, taskId, input.clientId, input.contractId, input.deviceId);
  return taskId;
}

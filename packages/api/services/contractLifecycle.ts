export type ContractWriteStatus = 'draft';

/**
 * Creating or editing a contract only ever writes a draft (DEC-CT-01).
 *
 * The client-supplied status is untrusted and ignored. Every other state has
 * its own guarded route: activation is POST /contracts/:id/approve, discarding
 * a draft is POST /:id/reject (both gated by contracts.close), cancelling an
 * active contract is POST /:id/cancel, and completion comes only from the
 * financial settlement. Letting create/edit pass a terminal state through
 * would bypass those gates and their side effects.
 */
export function deriveContractWriteStatus(_status: unknown): ContractWriteStatus {
  return 'draft';
}

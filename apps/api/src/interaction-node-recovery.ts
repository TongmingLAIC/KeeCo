import type { NodeEffectRecord } from '@keeco/interaction-contracts';
import type { InteractionStore } from '@keeco/interaction-runtime';

/** Ingest evidence only after authenticating the node and matching the durable business binding. */
export async function reconcileNodeBusinessEffect(
  store: InteractionStore,
  effect: NodeEffectRecord,
  _remoteNodeOf?: (alias: string) => string | null
): Promise<void> {
  if (!effect.business) return;
  const { receipt, actionDigest } = effect.business;
  const operation = await store.getOperation(receipt.operationId);
  if (!operation) return; // Human-control receipts have no agent operation row.
  const resource = await store.getResource(operation.resourceId);
  if (
    !resource ||
    operation.invocationId !== effect.key.invocationId ||
    operation.authorityDomain !== effect.key.authorityDomain ||
    operation.argsDigest !== actionDigest ||
    resource.launchSpec.executionNodeId !== effect.key.nodeId ||
    receipt.execution !== effect.execution ||
    receipt.effect !== effect.effect
  )
    throw new Error('节点日志与权威业务操作不匹配。');
  if (receipt.execution === 'unknown') {
    await store.markUnknown(operation.id, 'node-journal-effect-unknown', new Date());
    return;
  }
  await store.settleOperation({
    operationId: operation.id,
    receipt,
    journalEvidence: true,
    now: new Date()
  });
}

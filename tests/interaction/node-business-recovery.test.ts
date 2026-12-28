import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { InteractionStore } from '@keeco/interaction-runtime';
import type { NodeEffectRecord } from '@keeco/interaction-contracts';
import { reconcileNodeBusinessEffect } from '../../apps/api/src/interaction-node-recovery.js';

function fixture() {
  const nodeId = newEntityId(),
    invocationId = newEntityId(),
    operationId = newEntityId();
  const resourceId = newEntityId();
  const receipt = {
    operationId,
    execution: 'completed' as const,
    effect: 'confirmed' as const,
    verification: 'not_checked' as const,
    attachmentIds: []
  };
  const effect: NodeEffectRecord = {
    key: { nodeId, invocationId, authorityDomain: 'test' },
    operationId: newEntityId(),
    execution: 'completed',
    effect: 'confirmed',
    argsDigest: 'b'.repeat(64),
    business: { receipt, actionDigest: 'a'.repeat(64) }
  };
  const calls = {
    getOperation: vi.fn(async () => ({
      id: operationId,
      resourceId,
      invocationId,
      authorityDomain: 'test',
      argsDigest: 'a'.repeat(64)
    })),
    getResource: vi.fn(async () => ({ launchSpec: { executionNodeId: nodeId } })),
    settleOperation: vi.fn(async () => undefined),
    markUnknown: vi.fn(async () => undefined)
  };
  return { effect, calls, store: calls as unknown as InteractionStore };
}

describe('node journal to business operation recovery', () => {
  it('reconciles from the durable node seal before volatile alias registrations are restored', async () => {
    const { effect, calls, store } = fixture();
    await reconcileNodeBusinessEffect(store, effect, () => null);
    expect(calls.settleOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operationId: effect.business!.receipt.operationId,
        receipt: effect.business!.receipt,
        journalEvidence: true
      })
    );
  });
  it.each(['node', 'invocation', 'digest', 'receipt'] as const)(
    'rejects mismatched %s evidence without settling the business row',
    async (part) => {
      const { effect, calls, store } = fixture();
      const corrupted = structuredClone(effect);
      if (part === 'node') corrupted.key.nodeId = newEntityId();
      if (part === 'invocation') corrupted.key.invocationId = newEntityId();
      if (part === 'digest') corrupted.business!.actionDigest = 'b'.repeat(64);
      if (part === 'receipt') corrupted.business!.receipt.effect = 'none';
      await expect(reconcileNodeBusinessEffect(store, corrupted)).rejects.toThrow(
        '节点日志与权威业务操作不匹配。'
      );
      expect(calls.settleOperation).not.toHaveBeenCalled();
      expect(calls.markUnknown).not.toHaveBeenCalled();
    }
  );
  it('keeps unknown effects unknown even after journal acknowledgement', async () => {
    const { effect, calls, store } = fixture();
    const unknown = {
      ...effect,
      execution: 'unknown' as const,
      business: {
        ...effect.business!,
        receipt: { ...effect.business!.receipt, execution: 'unknown' as const }
      }
    };
    await reconcileNodeBusinessEffect(store, unknown);
    expect(calls.markUnknown).toHaveBeenCalled();
    expect(calls.settleOperation).not.toHaveBeenCalled();
  });
});

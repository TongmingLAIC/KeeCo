import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { ActionReceipt, NodeEffectRecord, NodeMessage } from '@keeco/interaction-contracts';
import { FileNodeJournal, NodeBrokerClient } from '@keeco/interaction-node';
import {
  CountingExecutor,
  makeEnvelope,
  makeLink,
  resign,
  sha256
} from './helpers/remote-harness.js';

/**
 * WP10 acceptance A09/A10 over the remote link — command/cancel/receipt
 * dedupe on the node journal: the same operation never re-executes, digest
 * conflicts refuse, crash windows surface `unknown`, and every retransmitted
 * receipt keeps its original operation id.
 */

function receipts(inbox: readonly unknown[]): ActionReceipt[] {
  return inbox
    .filter(
      (message): message is Extract<NodeMessage, { type: 'receipt' }> =>
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        (message as { type: string }).type === 'receipt'
    )
    .map((message) => message.receipt);
}

describe('remote node dedupe (A09/A10)', () => {
  it('a duplicate command retransmits the stored receipt and never re-executes', async () => {
    const harness = makeLink();
    const envelope = makeEnvelope({ secret: harness.secret });
    await harness.send(envelope);
    await harness.send(envelope); // duplicate on the wire
    expect(harness.executor.calls).toHaveLength(1);
    const got = receipts(harness.transport.cpInbox);
    expect(got).toHaveLength(2);
    expect(got[0]!.operationId).toBe(got[1]!.operationId);
    expect(got[0]!.execution).toBe('completed');
  });

  it('the same invocation id with different args is a digest conflict, refused without execution', async () => {
    const harness = makeLink();
    const envelope = makeEnvelope({ secret: harness.secret });
    await harness.send(envelope);
    const before = receipts(harness.transport.cpInbox).length;
    const conflicting = makeEnvelope({
      secret: harness.secret,
      overrides: { invocationId: envelope.invocationId, argsDigest: sha256('different-args') }
    });
    await harness.send(conflicting);
    expect(harness.executor.calls).toHaveLength(1);
    expect(receipts(harness.transport.cpInbox)).toHaveLength(before);
  });

  it('an accepted-but-unsettled crash window re-reports unknown under the same operation id, never re-executes (A09)', async () => {
    const harness = makeLink({
      executor: new CountingExecutor([
        () => {
          throw new Error('node crashed after accept');
        }
      ])
    });
    const envelope = makeEnvelope({ secret: harness.secret });
    // The executor throw propagates out of handle — accept is journaled, no effect.
    await expect(harness.link.handle({ type: 'envelope', envelope })).rejects.toThrow(
      'node crashed after accept'
    );
    expect(harness.journal.unsettledKeys()).toHaveLength(1);
    // Re-send: same id, unknown effect, NO second execution attempt.
    await harness.send(envelope);
    expect(harness.executor.calls).toHaveLength(1);
    const got = receipts(harness.transport.cpInbox);
    const unknown = got.find((receipt) => receipt.execution === 'unknown');
    expect(unknown).toBeDefined();
    expect(unknown!.effect).toBe('possible');
    const accepted = harness.journal.read({
      authorityDomain: envelope.authorityDomain,
      nodeId: harness.claims.nodeId,
      invocationId: envelope.invocationId
    });
    expect(accepted.readable && accepted.lookup.operationId).toBe(unknown!.operationId);
  });

  it('a cancel tombstone refuses later commands for that invocation', async () => {
    const harness = makeLink();
    const envelope = makeEnvelope({ secret: harness.secret });
    const cancel = resign(harness.secret, envelope, { kind: 'cancel' });
    await harness.send(cancel);
    expect(harness.executor.calls).toHaveLength(0);
    // The plain command for the cancelled invocation is refused.
    const result = await harness.link.handle({ type: 'envelope', envelope });
    expect(result).toEqual({ handled: false, refusal: { kind: 'cancelled' } });
    expect(harness.executor.calls).toHaveLength(0);
  });

  it('a duplicate cancel for an already-settled operation retransmits the settled receipt', async () => {
    const harness = makeLink();
    const envelope = makeEnvelope({ secret: harness.secret });
    const cancel = resign(harness.secret, envelope, { kind: 'cancel' });
    await harness.send(envelope); // executes and settles
    await harness.send(cancel);
    expect(harness.executor.calls).toHaveLength(1);
    const got = receipts(harness.transport.cpInbox);
    expect(got).toHaveLength(2);
    expect(got[0]!.operationId).toBe(got[1]!.operationId);
    expect(got[1]!.execution).toBe('completed');
  });

  it('the file journal replays across a restart: settled stays settled, torn tails are dropped, corruption blocks', () => {
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-node-journal-'));
    const operationId = newEntityId();
    const nodeId = newEntityId();
    const invocationId = newEntityId();
    try {
      const path = resolve(directory, 'journal.jsonl');
      const first = new FileNodeJournal(path);
      first.append({
        type: 'accept',
        operationId,
        key: { authorityDomain: 'a', nodeId, invocationId },
        argsDigest: sha256('x'),
        acceptedMs: 1
      });
      first.append({
        type: 'effect',
        operationId,
        key: { authorityDomain: 'a', nodeId, invocationId },
        argsDigest: sha256('x'),
        execution: 'completed',
        effect: 'confirmed'
      });
      // Torn write: half a line at the tail.
      writeFileSync(path, readFileSync(path, 'utf8') + '{"type":"effe', { flag: 'a' });
      first.close();

      const reopened = new FileNodeJournal(path);
      expect(reopened.settledEffects()).toHaveLength(1);
      expect(reopened.unsettledKeys()).toHaveLength(0);

      // close() releases the descriptor and is idempotent; an append after
      // close fails loudly instead of pretending the entry is durable (the
      // persist-before-push order keeps in-memory state clean on failure).
      reopened.close();
      reopened.close();
      expect(() =>
        reopened.append({
          type: 'cancel',
          key: { authorityDomain: 'a', nodeId, invocationId },
          reason: 'post-close',
          cancelledMs: 2
        })
      ).toThrow();

      // Real corruption mid-file blocks recovery — never "no history".
      writeFileSync(path, '{"type":"garbage"}\n' + readFileSync(path, 'utf8'));
      expect(() => new FileNodeJournal(path)).toThrow(/journal unreadable/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('resendSettled retransmits every settled receipt with its original ids', async () => {
    const harness = makeLink();
    const one = makeEnvelope({ secret: harness.secret });
    const two = makeEnvelope({ secret: harness.secret });
    await harness.send(one);
    await harness.send(two);
    harness.transport.cpInbox.length = 0; // simulate total ACK loss
    harness.link.resendSettled();
    const settled = harness.transport.cpInbox.filter(
      (message): message is Extract<NodeMessage, { type: 'receipt' }> =>
        (message as { type: string }).type === 'receipt'
    ) as Extract<NodeMessage, { type: 'receipt' }>[];
    const byOperation = new Set(settled.map((message) => message.receipt.operationId));
    expect(byOperation.size).toBe(2);
    const journalEffects: NodeEffectRecord[] = harness.journal.settledEffects();
    for (const effect of journalEffects) expect(byOperation.has(effect.operationId)).toBe(true);
  });

  it('unsettledKeys and settledEffects distinguish composite (authorityDomain, nodeId, invocationId) keys', () => {
    const directory = mkdtempSync(resolve(tmpdir(), 'keeco-node-journal-key-'));
    const path = resolve(directory, 'journal.jsonl');
    const nodeId = newEntityId();
    const sharedInvocationId = newEntityId();
    const digest = sha256(JSON.stringify({ ok: true }));
    try {
      const journal = new FileNodeJournal(path);
      journal.append({
        type: 'effect',
        operationId: newEntityId(),
        key: { authorityDomain: 'dom-a', nodeId, invocationId: sharedInvocationId },
        argsDigest: digest,
        execution: 'completed',
        effect: 'confirmed'
      });
      journal.append({
        type: 'accept',
        operationId: newEntityId(),
        key: { authorityDomain: 'dom-b', nodeId, invocationId: sharedInvocationId },
        argsDigest: digest,
        acceptedMs: 1_000
      });
      journal.append({
        type: 'effect',
        operationId: newEntityId(),
        key: { authorityDomain: 'dom-c', nodeId, invocationId: sharedInvocationId },
        argsDigest: digest,
        execution: 'completed',
        effect: 'confirmed'
      });
      journal.close();

      const reopened = new FileNodeJournal(path);
      try {
        expect(reopened.unsettledKeys()).toEqual([
          { authorityDomain: 'dom-b', nodeId, invocationId: sharedInvocationId }
        ]);
        expect(reopened.settledEffects().map((entry) => entry.key.authorityDomain)).toEqual([
          'dom-a',
          'dom-c'
        ]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('NodeBrokerClient.getArgs refuses non-JSON 200 responses instead of throwing TypeError', async () => {
    const client = new NodeBrokerClient({
      baseUrl: 'http://127.0.0.1:1/api/v1/interactions/node-broker',
      nodeId: newEntityId(),
      secret: 'broker-secret',
      fetchImpl: async () =>
        new Response('<html>gateway error</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
    });
    const outcome = await client.getArgs({
      invocationId: newEntityId(),
      argsDigest: sha256(JSON.stringify({ action: 'click' }))
    });
    expect(outcome).toEqual({ status: 'refused', detail: 'args payload malformed' });
  });
});

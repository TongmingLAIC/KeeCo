// Session projection and accepted-summary persistence only; no model calls or model substitute.
import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SESSION_SUMMARY_PROVENANCE_LIMITS } from '@keeco/agent-protocol';
import { sessionToolEvidence } from '@keeco/agent-runtime';
import { desktopFileToolIds } from '@keeco/plugins/workspace-files';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionItemProjection
} from '@keeco/session';
import { SessionContextService } from '../packages/session/src/context.js';
import {
  codingReceiptForCompaction,
  sessionSummaryProvenance
} from '../packages/session/src/summary-provenance.js';

async function fixture() {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const scope = { tenantId: newEntityId() },
    sessionId = newEntityId(),
    userId = newEntityId();
  await store.createSession({
    ...scope,
    sessionId,
    workspaceId: 'personal',
    ownerType: 'human',
    ownerId: userId,
    title: 'History',
    now: new Date(0)
  });
  const traces = new Map<string, unknown>();
  const context = new SessionContextService({
    recordedResults: recordedResultFacts,
    store,
    admission,
    runs: {
      getRun: async () => null,
      getCall: async (_tenant, _session, runId, callId) => traces.get(`${runId}:${callId}`) ?? null
    }
  });
  const add = async (tool = 'data.read') => {
    const runId = newEntityId(),
      callId = `tool:${newEntityId()}`;
    const reference = `call:${runId}:${callId}`;
    traces.set(`${runId}:${callId}`, {
      runId,
      callId,
      tool,
      outcome: 'succeeded',
      invocation: { id: callId, name: tool, arguments: '{"generationId":"original"}' },
      result: { text: 'Private source body', artifact: { version: 1, name: 'original' } }
    });
    await store.appendEvents(scope, sessionId, [
      {
        eventId: `receipt:${runId}`,
        type: 'call.updated',
        audience: 'members',
        source: { kind: 'run', id: runId, eventId: callId },
        actor: { type: 'agent', id: 'builtin:assistant' },
        itemId: reference,
        payload: { kind: 'tool', runId, callId, tool, sourceInputSeq: 1 },
        occurredAt: new Date()
      }
    ]);
    await new SessionItemProjection({ store }).advance(scope, sessionId);
    return reference;
  };
  const snapshot = () => context.buildSnapshot(scope, sessionId, { beforeInputSeq: 2 });
  const compact = async (throughSeq: number, text = 'Accepted summary') => {
    const source = await snapshot();
    await context.compactAutomatically(scope, sessionId, {
      actor: { type: 'human', id: userId },
      now: new Date(),
      throughSeq,
      summaryText: text,
      sourceDigest: source.digest,
      beforeInputSeq: 2,
      modelId: 'original-model'
    });
    return source;
  };
  return { store, scope, sessionId, context, add, snapshot, compact, userId, traces };
}

it('persists only covered tool references, leaving original content in its ledger', async () => {
  const f = await fixture();
  const covered = await f.add();
  const throughSeq = await f.store.eventHead(f.scope, f.sessionId);
  const tail = await f.add('agent.result');
  const original = await f.compact(throughSeq);
  const events = await f.store.listEvents(f.scope, f.sessionId, { limit: 100 });
  const event = events.events.find((e) => e.type === 'context.compacted')!;
  const evidence = sessionToolEvidence(original.sections).find((e) => e.reference === covered)!;
  expect(evidence).toBeDefined();
  expect(event.payload).toMatchObject({
    summaryProvenance: {
      version: 'keeco-session-summary-provenance-v1',
      sourceDigest: original.digest,
      sources: [
        {
          kind: 'tool',
          reference: covered,
          digest: evidence.digest,
          tool: 'data.read',
          runId: evidence.runId,
          callId: evidence.callId
        }
      ]
    }
  });
  expect(JSON.stringify(event.payload)).not.toContain('Private source body');
  const after = await f.snapshot();
  expect(after.sections.find((s) => s.role === 'summary')?.summarySource).toMatchObject({
    sessionId: f.sessionId,
    itemId: `compaction:${throughSeq}`,
    fingerprint: expect.any(String)
  });
  expect(sessionToolEvidence(after.sections).map((e) => e.reference)).toEqual([tail]);
});

it('keeps the aggregate read result out of summary input and persisted sources', async () => {
  const f = await fixture();
  const reference = await f.add('tools.script');
  const snapshot = await f.compact(await f.store.eventHead(f.scope, f.sessionId));
  const section = snapshot.sections.find((item) => item.sourceItemId === reference)!;
  expect(section.text).toContain('Private source body');
  expect(JSON.parse(codingReceiptForCompaction(section).text)).toEqual({
    codingOperation: 'tools.script',
    receiptItemId: reference
  });
  const events = await f.store.listEvents(f.scope, f.sessionId, { limit: 100 });
  expect(events.events.find((item) => item.type === 'context.compacted')?.payload).toMatchObject({
    summaryProvenance: { sources: [] }
  });
});

it('keeps desktop file paths and metadata out of summary input while retaining receipt IDs', async () => {
  const f = await fixture();
  const path = 'private/quarterly-report.pdf';
  const expected = [];
  for (const tool of desktopFileToolIds) {
    const reference = await f.add(tool);
    const trace = f.traces.get(reference.slice('call:'.length)) as {
      invocation: { arguments: string };
      result: unknown;
    };
    trace.invocation.arguments = JSON.stringify({ path, expectedVersion: 1 });
    trace.result = {
      name: 'quarterly-report.pdf',
      version: 1,
      status: tool === 'os.files.inspect' ? 'inspected' : 'opened'
    };
    expected.push({ codingOperation: tool, receiptItemId: reference });
  }
  const through = await f.store.eventHead(f.scope, f.sessionId);
  const snapshot = await f.compact(through);
  const receipts = snapshot.sections.filter((section) => section.role === 'notice');
  expect(
    receipts.map(codingReceiptForCompaction).map((section) => JSON.parse(section.text))
  ).toEqual(expected);
  expect(receipts.every((section) => section.text.includes(path))).toBe(true);
  const events = await f.store.listEvents(f.scope, f.sessionId, { limit: 100 });
  const event = events.events.find((entry) => entry.type === 'context.compacted')!;
  expect(event.payload).toMatchObject({ summaryProvenance: { sources: [] } });
  expect(JSON.stringify(event.payload)).not.toContain('quarterly-report.pdf');
});

it('retains the exact original ledger result encoding used by the evidence reader', async () => {
  const f = await fixture();
  const reference = await f.add();
  const trace = [...f.traces.values()][0];
  const original = sessionToolEvidence([
    {
      role: 'notice',
      inputId: null,
      text: JSON.stringify({ traceReference: reference, trace, truncated: false })
    }
  ])[0]!;
  await f.compact(await f.store.eventHead(f.scope, f.sessionId));
  const event = (await f.store.listEvents(f.scope, f.sessionId, { limit: 100 })).events.find(
    (entry) => entry.type === 'context.compacted'
  )!;
  expect(event.payload).toMatchObject({
    summaryProvenance: {
      sources: [
        {
          kind: 'tool',
          reference,
          digest: original.digest
        }
      ]
    }
  });
});

it('inherits the exact earlier summary item proof when compacting a summary again', async () => {
  const f = await fixture();
  await f.add();
  await f.compact(await f.store.eventHead(f.scope, f.sessionId));
  const prior = (await f.snapshot()).sections.find((s) => s.role === 'summary')!;
  const copy = await f.add('session.evidence.read');
  await f.compact(await f.store.eventHead(f.scope, f.sessionId), 'Later accepted summary');
  const events = (await f.store.listEvents(f.scope, f.sessionId, { limit: 100 })).events;
  const event = events.filter((e) => e.type === 'context.compacted').at(-1)!;
  expect(event.payload).toMatchObject({
    summaryProvenance: {
      sources: [
        { kind: 'summary', source: prior.summarySource },
        { kind: 'tool', reference: copy, tool: 'session.evidence.read' }
      ]
    }
  });
});

it('keeps manual summaries distinguishable through their original item and fingerprint', async () => {
  const f = await fixture();
  await f.add();
  await f.context.compact(f.scope, f.sessionId, {
    throughSeq: await f.store.eventHead(f.scope, f.sessionId),
    summaryText: 'Owner written summary',
    actor: { type: 'human', id: f.userId },
    now: new Date()
  });
  const summary = (await f.snapshot()).sections.find((s) => s.role === 'summary')!;
  expect(summary.summarySource).toMatchObject({
    sessionId: f.sessionId,
    fingerprint: expect.any(String)
  });
  const event = (await f.store.listEvents(f.scope, f.sessionId, { limit: 100 })).events.find(
    (e) => e.type === 'context.compacted'
  )!;
  expect(event.payload).not.toHaveProperty('automatic');
  expect(event.payload).not.toHaveProperty('summaryProvenance');
});

it.each([511, 512])(
  'checks the complete %i-leaf provenance budget before persisting',
  async (count) => {
    const f = await fixture();
    for (let index = 0; index < count; index++) await f.add();
    const before = await f.snapshot();
    const head = await f.store.eventHead(f.scope, f.sessionId);
    if (count === 511) {
      await f.compact(head);
      expect((await f.snapshot()).sections.some((section) => section.role === 'summary')).toBe(
        true
      );
    } else {
      await expect(f.compact(head)).rejects.toThrow('摘要来源');
      expect(await f.store.eventHead(f.scope, f.sessionId)).toBe(head);
      expect((await f.snapshot()).digest).toBe(before.digest);
    }
  }
);

it('refuses a seventeenth ancestor level before replacing readable history', async () => {
  const f = await fixture();
  await f.add();
  for (let depth = 0; depth <= 16; depth++) {
    await f.compact(await f.store.eventHead(f.scope, f.sessionId), `Summary ${depth}`);
  }
  const before = await f.snapshot();
  const head = await f.store.eventHead(f.scope, f.sessionId);
  await expect(f.compact(head, 'Too deep')).rejects.toThrow('摘要来源');
  expect(await f.store.eventHead(f.scope, f.sessionId)).toBe(head);
  expect((await f.snapshot()).digest).toBe(before.digest);
});

it('counts the original full ancestor item and the new summary together before writing', async () => {
  const f = await fixture();
  await f.add();
  await f.context.compact(f.scope, f.sessionId, {
    throughSeq: await f.store.eventHead(f.scope, f.sessionId),
    summaryText: 'Original owner summary',
    actor: { type: 'human', id: f.userId },
    now: new Date()
  });
  const summary = (await f.snapshot()).sections.find((section) => section.role === 'summary')!;
  const [item] = await f.store.listItems(f.scope, f.sessionId, {
    afterSeq: -1,
    limit: 2,
    itemIds: [summary.summarySource!.itemId]
  });
  const bytes = new TextEncoder().encode(JSON.stringify(item)).length;
  // Legacy metadata is part of the original item fingerprint even though it
  // is absent from displayed summary text and the next model snapshot.
  await f.store.foldItemEvent(f.scope, f.sessionId, {
    itemId: item!.itemId,
    kind: item!.kind,
    parentItemId: null,
    audience: item!.audience,
    throughSeq: Number(item!.throughCursor) + 1,
    payload: {
      ...(item!.payload as Record<string, unknown>),
      legacyMetadata: 'x'.repeat(SESSION_SUMMARY_PROVENANCE_LIMITS.bytes - bytes - 128)
    },
    now: new Date()
  });
  const [large] = await f.store.listItems(f.scope, f.sessionId, {
    afterSeq: -1,
    limit: 2,
    itemIds: [item!.itemId]
  });
  expect(new TextEncoder().encode(JSON.stringify(large)).length).toBeLessThan(
    SESSION_SUMMARY_PROVENANCE_LIMITS.bytes
  );
  const head = await f.store.eventHead(f.scope, f.sessionId);
  const before = await f.snapshot();
  await expect(f.compact(head)).rejects.toThrow('摘要来源');
  expect(await f.store.eventHead(f.scope, f.sessionId)).toBe(head);
  expect((await f.snapshot()).digest).toBe(before.digest);
});

it.each([
  'summary',
  'truncated-tool',
  'conflicting-tool',
  'malformed-tool',
  'missing-tool'
] as const)('refuses unprovable %s sources instead of recording an empty proof', async (kind) => {
  const f = await fixture();
  await f.add();
  const snapshot = await f.snapshot();
  const tool = snapshot.sections.find((s) => s.role === 'notice')!;
  let sections = [...snapshot.sections];
  if (kind === 'summary') sections = [{ ...tool, role: 'summary' }];
  if (kind === 'truncated-tool')
    sections = [{ ...tool, text: JSON.stringify({ ...JSON.parse(tool.text), truncated: true }) }];
  if (kind === 'malformed-tool' || kind === 'missing-tool') {
    const wrapper = JSON.parse(tool.text);
    if (kind === 'malformed-tool') wrapper.trace = 'broken trace with private source body';
    else delete wrapper.trace.tool;
    sections = [{ ...tool, text: JSON.stringify(wrapper) }];
  }
  if (kind === 'conflicting-tool') {
    const wrapper = JSON.parse(tool.text);
    sections.push({
      ...tool,
      text: JSON.stringify({
        ...wrapper,
        trace: { ...wrapper.trace, result: { text: 'changed' } }
      })
    });
  }
  expect(() =>
    sessionSummaryProvenance({ ...snapshot, sections }, Number.MAX_SAFE_INTEGER)
  ).toThrow();
});

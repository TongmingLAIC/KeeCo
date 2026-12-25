/** Prepared for US14: dispatch receipts, projection recovery and real context consumption. */
import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CallCorrelationRecord } from '@keeco/harness';
import { sealModelDispatchInput } from '@keeco/harness';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  createSessionModelReceiptProjector,
  hydrateSessionItems,
  projectSessionModelMessage,
  readLegacySessionModelMessage,
  readSessionModelMessage,
  readSessionAssistantMessage,
  SessionModelMessages,
  SqlSessionMessageEvidenceSource
} from '@keeco/execution-plane';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionContextService,
  SessionItemProjection,
  openSqliteSessionStore
} from '@keeco/session';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';

const scope = { tenantId: 'tenant' };
const sessionId = 'session';
const run = { runId: 'run', runRole: 'root', sourceInputSeq: 1 };
function reply(
  callId: string,
  text: string,
  at: string,
  outcome: 'succeeded' | 'failed' | 'cancelled' = 'succeeded'
): CallCorrelationRecord {
  return {
    runId: run.runId,
    callId,
    attemptId: `${callId}:attempt`,
    kind: 'model',
    providerOrTool: 'provider',
    dispatchState: 'completed',
    intentRecordedAt: at,
    receiptRecordedAt: at,
    receipt: {
      outcome,
      result: { text: 'aggregate must not override blocks' },
      blocks: [{ type: 'text', text }],
      ...(outcome === 'succeeded' ? {} : { reason: 'interrupted' })
    }
  };
}
async function fixture() {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  await store.createSession({
    sessionId,
    tenantId: scope.tenantId,
    workspaceId: 'workspace',
    ownerType: 'human',
    ownerId: 'owner',
    title: '',
    now: new Date('2026-10-01T00:00:00Z')
  });
  return { store, admission, projection: new SessionItemProjection({ store }) };
}

describe('one reply per actual model dispatch', () => {
  it('keeps internal tool-review receipts out of replies and recovered projections', async () => {
    const h = await fixture();
    const call = {
      ...reply('review', '{"choice":"allow","reason":"within task"}', '2026-10-01T00:00:01Z'),
      modelInput: sealModelDispatchInput({ purpose: 'tool-review', messages: [] })
    };
    expect(readSessionModelMessage(call)).toBeNull();
    expect(readSessionAssistantMessage(call)).toBeNull();
    await projectSessionModelMessage(h.store, scope, sessionId, run, call);
    await h.projection.advance(scope, sessionId);
    expect(await h.store.listItems(scope, sessionId)).toEqual([]);
  });
  it('projects one authoritative finalization reply and ignores untrusted or unsuccessful lookalikes', async () => {
    const h = await fixture();
    const call: CallCorrelationRecord = {
      ...reply('finish', '', '2026-10-01T00:00:01Z'),
      kind: 'tool',
      providerOrTool: 'agent.finish',
      intent: {
        arguments: {},
        schemaDigest: 'test-finalization',
        sideEffect: 'none',
        executionPin: { capability: 'agent.finish' }
      },
      receipt: {
        outcome: 'succeeded',
        result: {
          isError: false,
          concludesTurn: true,
          value: { status: 'completed', summary: '已修改并通过验证。' }
        }
      }
    };
    expect(readSessionModelMessage(call)).toBeNull();
    expect(readSessionAssistantMessage(call)?.text).toBe('已修改并通过验证。');
    for (const invalid of [
      { ...call, dispatchState: 'in-flight' as const },
      { ...call, intent: { ...call.intent!, executionPin: { capability: 'plugin.finish' } } },
      { ...call, receipt: { ...call.receipt!, outcome: 'failed' as const } },
      {
        ...call,
        receipt: {
          outcome: 'succeeded' as const,
          result: {
            isError: false,
            value: { status: 'completed', summary: 'old non-terminal receipt' }
          }
        }
      }
    ])
      expect(readSessionAssistantMessage(invalid)).toBeNull();
    await projectSessionModelMessage(h.store, scope, sessionId, run, call);
    await projectSessionModelMessage(h.store, scope, sessionId, run, call);
    await h.projection.advance(scope, sessionId);
    expect((await h.store.listItems(scope, sessionId)).map((item) => item.itemId)).toEqual([
      'message:run:finish'
    ]);
    expect((await h.store.listItems(scope, sessionId))[0]?.payload).toMatchObject({
      phase: 'final_answer'
    });
    expect(
      JSON.stringify(await h.store.listEvents(scope, sessionId, { afterSeq: -1 }))
    ).not.toContain('已修改并通过验证。');
  });
  it('projects a displayable summary from a tool-only model step without copying it into events', async () => {
    const h = await fixture();
    const call: CallCorrelationRecord = {
      ...reply('step', '', '2026-10-01T00:00:01Z'),
      receipt: {
        outcome: 'succeeded',
        blocks: [
          { type: 'reasoning', text: 'private' },
          { type: 'reasoning', publicSummary: true, text: '先核对可用资料。' },
          { type: 'tool-call', id: 't', name: 'read', arguments: '{}' }
        ]
      }
    };
    expect(readSessionModelMessage(call)).toMatchObject({
      text: '',
      reasoningSummary: '先核对可用资料。'
    });
    expect(await projectSessionModelMessage(h.store, scope, sessionId, run, call)).toBe(true);
    await h.projection.advance(scope, sessionId);
    expect((await h.store.listItems(scope, sessionId))[0]?.payload).toMatchObject({
      outputLength: 0,
      reasoningSummaryLength: 8
    });
    expect(
      JSON.stringify(await h.store.listEvents(scope, sessionId, { afterSeq: -1 }))
    ).not.toMatch(/先核对|private/);
  });
  it('projects public text alongside catalogue calls without publishing private blocks', async () => {
    const h = await fixture();
    const call: CallCorrelationRecord = {
      ...reply('lookup', '', '2026-10-01T00:00:01Z'),
      receipt: {
        outcome: 'succeeded',
        blocks: [
          { type: 'text', text: '我先查询目录。' },
          { type: 'reasoning', text: 'private' },
          { type: 'tool-call', id: 'd', name: 'tools.load', arguments: '{}' }
        ]
      }
    };
    expect(readSessionModelMessage(call)).toEqual({
      text: '我先查询目录。',
      status: 'succeeded',
      failure: null
    });
    expect(await projectSessionModelMessage(h.store, scope, sessionId, run, call)).toBe(true);
    await h.projection.advance(scope, sessionId);
    expect((await h.store.listItems(scope, sessionId)).map((item) => item.itemId)).toEqual([
      'message:run:lookup'
    ]);
    expect(
      readSessionModelMessage({ ...call, receipt: { ...call.receipt!, outcome: 'failed' } })?.text
    ).toBe('我先查询目录。');
  });
  it('recovers a missed public lookup summary from SQLite once and hydrates the complete text', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-session-messages-'));
    try {
      const database = await SqliteDatabase.open(join(directory, 'test.db'));
      try {
        const runs = await SqliteRunStore.open(database);
        const ledger = localRunLedger(database);
        const store = await openSqliteSessionStore(database);
        const at = '2026-10-01T00:00:01.000Z';
        await store.createSession({
          ...scope,
          sessionId,
          workspaceId: 'workspace',
          ownerType: 'human',
          ownerId: 'owner',
          title: '',
          now: new Date(at)
        });
        await database.query(
          `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,
            idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,
            created_at,updated_at,session_id,run_role)
          VALUES (?,?,'workspace','local','test','test','succeeded',?,'{}','{}',1,'null','null',?,?,?,'root')`,
          [
            run.runId,
            scope.tenantId,
            JSON.stringify({
              sessionContext: { sessionId, sourceInputSeq: 1, answeringInputSeq: 4 }
            }),
            at,
            at,
            sessionId
          ]
        );
        const summary = '核对已加载的能力。\n\n' + '查询结果。'.repeat(600) + '过程末尾。';
        const receipt = {
          outcome: 'succeeded',
          blocks: [
            { type: 'text', text: '我先查询目录。' },
            { type: 'reasoning', text: 'private' },
            { type: 'reasoning', publicSummary: true, text: summary },
            { type: 'tool-call', id: 'load', name: 'tools.load', arguments: '{}' },
            { type: 'tool-call', id: 'find', name: 'plugins.search', arguments: '{}' }
          ]
        };
        await database.query(
          `INSERT INTO agent_call_correlations (run_id,call_id,attempt_id,kind,provider_or_tool,
            dispatch_state,intent_recorded_at,receipt,receipt_recorded_at)
          VALUES (?,'lookup','attempt','model','provider','completed',?,?,?)`,
          [run.runId, at, JSON.stringify(receipt), at]
        );
        const evidence = new SqlSessionMessageEvidenceSource(sqliteEngine(database));
        const projectionLedger = {
          loadProgressCorrelations: ledger.loadProgressCorrelations.bind(ledger),
          async loadCorrelations(): Promise<never> {
            throw new Error('sqlite_result_limit');
          }
        };
        const recovered = new SessionModelMessages(evidence, projectionLedger, store);
        await recovered.reconcile(scope, sessionId);
        await recovered.reconcile(scope, sessionId);
        await new SessionItemProjection({ store }).advance(scope, sessionId);
        const items = await store.listItems(scope, sessionId);
        expect(items.map((item) => item.itemId)).toEqual(['message:run:lookup']);
        expect(items[0]?.payload).toMatchObject({
          outputLength: '我先查询目录。'.length,
          reasoningSummaryLength: summary.length,
          answeringInputSeq: 4,
          timelineAt: at
        });
        const hydrated = await hydrateSessionItems(scope, items, {
          runs,
          ledger,
          admission: { getInput: async () => null },
          resources: { getSurface: async () => null },
          runBelongsToSession: async () => false
        });
        expect(hydrated[0]?.payload).toMatchObject({
          text: '我先查询目录。',
          reasoningSummary: summary
        });
        expect(JSON.stringify(hydrated)).not.toContain('private');
        const commit = createSessionModelReceiptProjector(store, runs, projectionLedger);
        expect(await commit(run.runId, 'lookup')).toBe(true);
        await database.query("UPDATE agent_runs SET run_role='child' WHERE id=?", [run.runId]);
        expect(await commit(run.runId, 'lookup')).toBe(false);
      } finally {
        await database.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('keeps reasoning-only receipts out of public session messages', async () => {
    const h = await fixture();
    const call: CallCorrelationRecord = {
      ...reply('reasoning-only', '', '2026-10-01T00:00:01Z'),
      receipt: {
        outcome: 'succeeded',
        blocks: [{ type: 'reasoning', text: '检查所需资料。' }]
      }
    };
    expect(readSessionModelMessage(call)).not.toHaveProperty('reasoning');
    await projectSessionModelMessage(h.store, scope, sessionId, run, call);
    await h.projection.advance(scope, sessionId);
    expect((await h.store.listItems(scope, sessionId)).map((item) => item.itemId)).toEqual([]);
    expect(
      JSON.stringify(await h.store.listEvents(scope, sessionId, { afterSeq: -1 }))
    ).not.toContain('检查所需资料。');
  });
  it('uses terminal text blocks and excludes reasoning, tools, unfinished and uncertain receipts', () => {
    const call = reply('c1', '实际文本', '2026-10-01T00:00:01Z');
    expect(
      readSessionModelMessage({
        ...call,
        receipt: {
          ...call.receipt!,
          blocks: [
            { type: 'reasoning', text: 'private model block' },
            { type: 'text', text: '实际文本' },
            { type: 'tool-call', id: 'tool', name: 'read', arguments: '{}' }
          ]
        }
      })?.text
    ).toBe('实际文本');
    expect(readSessionModelMessage({ ...call, kind: 'tool' })).toBeNull();
    expect(readSessionModelMessage({ ...call, dispatchState: 'in-flight' })).toBeNull();
    expect(readSessionModelMessage({ ...call, dispatchState: 'external-unknown' })).toBeNull();
    expect(
      readSessionModelMessage({ ...call, receipt: { outcome: 'external-unknown' } })
    ).toBeNull();
    expect(
      readSessionModelMessage({
        ...call,
        receipt: { outcome: 'succeeded', result: { text: '旧回执文本' } }
      })?.text
    ).toBe('旧回执文本');
  });

  it('recovers separate replies around tools, idempotently, without copying text into Session events', async () => {
    const h = await fixture();
    const first = reply('c1', '先读取资料。', '2026-10-01T00:00:01Z');
    const last = reply('c2', '读取完成。', '2026-10-01T00:00:03Z');
    await projectSessionModelMessage(h.store, scope, sessionId, run, first);
    await h.store.appendEvents(scope, sessionId, [
      {
        eventId: 'read:done',
        type: 'call.updated',
        source: { kind: 'run', id: run.runId, eventId: 'read:done' },
        actor: { type: 'service', id: 'projection' },
        itemId: 'tool:read',
        payload: { status: 'succeeded', timelineAt: '2026-10-01T00:00:02Z', sourceInputSeq: 1 },
        occurredAt: new Date('2026-10-01T00:00:02Z')
      }
    ]);
    await projectSessionModelMessage(h.store, scope, sessionId, run, last);
    await projectSessionModelMessage(h.store, scope, sessionId, run, first);
    await h.projection.advance(scope, sessionId);
    const before = await h.store.listItems(scope, sessionId);
    expect(before.map((item) => item.itemId)).toEqual([
      'message:run:c1',
      'tool:read',
      'message:run:c2'
    ]);
    expect(before.filter((item) => item.kind === 'agent_message')).toHaveLength(2);
    expect(
      JSON.stringify((await h.store.listEvents(scope, sessionId, { afterSeq: -1 })).events)
    ).not.toContain('先读取资料。');
    await h.projection.rebuild(scope, sessionId);
    expect(await h.store.listItems(scope, sessionId)).toEqual(before);
    await projectSessionModelMessage(
      h.store,
      scope,
      sessionId,
      { ...run, runRole: 'child' },
      reply('child', '不得写主线', '2026-10-01T00:00:04Z')
    );
    await h.projection.advance(scope, sessionId);
    expect(await h.store.listItems(scope, sessionId)).toEqual(before);
  });

  it('consumes exact committed replies in the next request, never duplicating aggregate output or partial failures', async () => {
    const h = await fixture();
    const replies = new Map([
      ['c1', '正在检查。'],
      ['c2', '检查完成。']
    ]);
    for (const [id, text] of replies)
      await projectSessionModelMessage(
        h.store,
        scope,
        sessionId,
        run,
        reply(id, text, `2026-10-01T00:00:0${id === 'c1' ? 1 : 3}Z`)
      );
    await projectSessionModelMessage(
      h.store,
      scope,
      sessionId,
      run,
      reply('failed', '未完成片段', '2026-10-01T00:00:04Z', 'failed')
    );
    await h.store.appendEvents(scope, sessionId, [
      {
        eventId: 'old-settlement',
        type: 'run.settled',
        source: { kind: 'run', id: run.runId, eventId: 'old-settlement' },
        actor: { type: 'service', id: 'projection' },
        itemId: 'run:run',
        payload: { runId: run.runId, sourceInputSeq: 1 },
        occurredAt: new Date('2026-10-01T00:00:05Z')
      }
    ]);
    await h.projection.advance(scope, sessionId);
    const reads: string[] = [];
    const context = new SessionContextService({
      recordedResults: recordedResultFacts,
      ...h,
      runs: {
        getRun: async () => {
          throw new Error('aggregate output must not be substituted');
        },
        getMessage: async (_tenantId, _sessionId, _runId, callId) => {
          reads.push(callId);
          return replies.get(callId) ?? null;
        }
      }
    });
    const snapshot = await context.buildSnapshot(scope, sessionId);
    expect(
      snapshot.sections.filter((section) => section.role === 'agent').map((section) => section.text)
    ).toEqual(['正在检查。', '检查完成。']);
    expect(reads).not.toContain('failed');
  });

  it('carries complete real tool receipts across a yielded Run, while excluding child and model call payloads', async () => {
    const h = await fixture();
    await projectSessionModelMessage(
      h.store,
      scope,
      sessionId,
      run,
      reply('model', '先核对资料。', '2026-10-01T00:00:01Z')
    );
    for (const [id, kind, parentItemId] of [
      ['read', 'tool', null],
      ['nested', 'tool', 'child'],
      ['model', 'model', null]
    ] as const) {
      await h.store.appendEvents(scope, sessionId, [
        {
          eventId: `${id}:done`,
          type: 'call.updated',
          source: { kind: 'run', id: run.runId, eventId: `${id}:done` },
          actor: { type: 'service', id: 'projection' },
          itemId: `call:${id}`,
          payload: {
            runId: run.runId,
            callId: id,
            kind,
            parentItemId,
            status: 'succeeded',
            sourceInputSeq: 1,
            timelineAt: '2026-10-01T00:00:02Z'
          },
          occurredAt: new Date('2026-10-01T00:00:02Z')
        }
      ]);
    }
    await h.projection.advance(scope, sessionId);
    const reads: string[] = [];
    const context = new SessionContextService({
      recordedResults: recordedResultFacts,
      ...h,
      runs: {
        getRun: async () => null,
        getMessage: async () => '先核对资料。',
        getCall: async (_tenant, _session, _run, callId) => {
          reads.push(callId);
          return { tool: 'documents.read', result: { excerpt: '真实读取的资料'.repeat(500) } };
        }
      }
    });
    const snapshot = await context.buildSnapshot(scope, sessionId);
    expect(reads).toEqual(['read']);
    const trace = snapshot.sections.find((section) => section.sourceItemId === 'call:read');
    expect(trace?.role).toBe('notice');
    expect(JSON.parse(trace!.text)).toMatchObject({
      traceReference: 'call:read',
      truncated: false
    });
    expect(JSON.parse(trace!.text).trace.result.excerpt).toBe('真实读取的资料'.repeat(500));
    expect(snapshot.sections.map((section) => section.sourceItemId)).toEqual([
      'message:run:model',
      'call:read'
    ]);
  });
});

it('keeps legacy public text on both successful and interrupted lookups', () => {
  const call = {
    kind: 'model' as const,
    result: { content: '正在查询', toolCalls: [{ name: 'tools.load' }] },
    error: null
  };
  expect(readLegacySessionModelMessage({ ...call, status: 'succeeded' })?.text).toBe('正在查询');
  expect(readLegacySessionModelMessage({ ...call, status: 'failed' })?.text).toBe('正在查询');
});

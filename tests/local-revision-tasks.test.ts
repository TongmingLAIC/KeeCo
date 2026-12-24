import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { sessionRuntimeTools } from '@keeco/plugins/sessions';
import type {
  DelegationSource,
  RevisionTaskResult,
  SessionDelegation,
  SessionDelegationRecord
} from '@keeco/plugins/sessions';
import {
  LocalRevisionTasks,
  type TaskSourceSnapshot
} from '../apps/api/src/local-revision-tasks.js';

it('reconciles only affected inputs, preserves stable outputs and refuses obsolete attempts across recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-revision-tasks-'));
  const db = await SqliteDatabase.open(join(root, 'ledger.sqlite'));
  try {
    const tenantId = newEntityId(),
      sessionId = newEntityId(),
      principal = {
        tenantId,
        subject: { kind: 'user', id: newEntityId() },
        localOwnerAuthentication: { ownerId: newEntityId() }
      };
    const run = {
      id: newEntityId(),
      workspaceId: newEntityId(),
      tenantId,
      status: 'running',
      barrier: { active: false },
      binding: { principal },
      input: { principal, sessionContext: { sessionId, sourceInputSeq: 1 } }
    } as unknown as RunRecord;
    await db.query(
      'CREATE TABLE agent_runs(id TEXT PRIMARY KEY,tenant_id TEXT,session_id TEXT,status TEXT)'
    );
    await db.query('INSERT INTO agent_runs VALUES (?,?,?,?)', [
      run.id,
      tenantId,
      sessionId,
      run.status
    ]);
    await db.query(
      'CREATE TABLE session_inputs(id TEXT,tenant_id TEXT,session_id TEXT,input_seq INTEGER)'
    );
    await db.query('INSERT INTO session_inputs VALUES(?,?,?,1)', [
      newEntityId(),
      tenantId,
      sessionId
    ]);
    const file = { kind: 'project-file', path: 'results.csv' } as const;
    const doc = { kind: 'office-document', documentId: newEntityId() } as const;
    const records: SessionDelegationRecord[] = [];
    let observed: RevisionTaskResult[] = [];
    let fileVersion = 1,
      docVersion = 1,
      allowFile = true;
    const fileId = newEntityId();
    const options = {
      db,
      runs: {
        getRun: async () => run,
        revalidateSessionRun: async () => ({ ok: true as const }),
        listNativeToolResults: async () => [
          {
            tool: 'session.delegations',
            callId: 'index',
            arguments: {},
            recordedAt: new Date(),
            value: { delegations: observed }
          }
        ]
      },
      sessions: { appendEvents: vi.fn(async () => []) },
      read: async (_run: RunRecord, source: DelegationSource): Promise<TaskSourceSnapshot> => {
        const isFile = source.kind === 'project-file';
        if (isFile && !allowFile) throw new Error('source access revoked');
        const version = source.version ?? (isFile ? fileVersion : docVersion);
        return {
          kind: source.kind,
          id: isFile ? fileId : doc.documentId,
          name: isFile ? 'results.csv' : 'references.docx',
          version,
          digest: String(version),
          text: String(version)
        };
      },
      delegations: () =>
        ({
          listForActor: async () => records,
          delegate: async (_scope, actor, _session, input) => {
            const record = {
              id: input.delegationId,
              parentRunId: run.id,
              childRunId: newEntityId(),
              createdByType: actor.type,
              createdById: actor.id,
              state: 'dispatched',
              resultValid: null,
              result: null,
              failure: null,
              taskPrompt: input.taskPrompt,
              resultSchema: input.resultSchema,
              context: { inputs: input.contextInputs }
            } as SessionDelegationRecord;
            records.push(record);
            return { outcome: 'created', delegation: record, childRunId: record.childRunId };
          }
        }) satisfies Pick<SessionDelegation, 'listForActor' | 'delegate'>
    };
    let host = new LocalRevisionTasks(options);
    await host.initialize();
    const submit = (callId: string, sources: DelegationSource[], dependsOn: string[] = []) =>
      host.submit(run, callId, { task: callId, sources, dependsOn });
    const a = await submit('extract', [file]);
    const b = await submit('conclude', [], [a.delegationId]);
    const c = await submit('references', [doc]);
    expect(b.state).toBe('pending');
    const settle = (name: string, result: string) =>
      Object.assign(records.filter((r) => r.taskPrompt === name).at(-1)!, {
        state: 'settled',
        result,
        resultValid: true
      });
    settle('extract', '74%');
    settle('references', 'R1');
    await host.advance();
    settle('conclude', 'below threshold');
    observed = (await host.results(run)).tasks;
    await host.beforePublish(run);
    expect(await host.plainReplyContinuation(run.id)).toBeUndefined();
    const firstAttempt = records[0]!;
    const child = {
      ...run,
      id: firstAttempt.childRunId!,
      parentRunId: run.id,
      idempotencyKey: 'delegation:' + firstAttempt.id
    };
    await host.authorizeChild(child);
    fileVersion++;
    await expect(host.authorizeChild(child)).rejects.toThrow('输入已经更新');
    await expect(host.beforePublish(run)).rejects.toThrow('协作结果正在更新');
    expect(await host.plainReplyContinuation(run.id)).toContain('session.delegations');
    expect(records.map((r) => r.taskPrompt)).toEqual([
      'extract',
      'references',
      'conclude',
      'extract'
    ]);
    expect((await host.results(run)).tasks.find((t) => t.id === c.delegationId)?.result).toBe('R1');
    host = new LocalRevisionTasks(options);
    await host.initialize();
    await Promise.all([host.advance(), host.advance()]);
    expect(records).toHaveLength(4);
    settle('extract', '74%');
    await host.advance();
    expect(records).toHaveLength(4); // Upstream output is identical.
    fileVersion++;
    await host.advance();
    settle('extract', '92%');
    await host.advance();
    settle('conclude', 'above threshold');
    await expect(host.beforePublish(run)).rejects.toThrow();
    observed = (await host.results(run)).tasks;
    await host.beforePublish(run);
    expect(await host.publicationSources(run)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('results.csv'),
        expect.stringContaining('references.docx')
      ])
    );
    const delegate = sessionRuntimeTools({
      resolve: () => ({ revisionTasks: host }) as never,
      interactions: []
    }).find((tool) => tool.id === 'session.delegate')!;
    const resultSchema = {
      type: 'object',
      properties: { rate: { type: 'number' } },
      required: ['rate']
    };
    const typed = await delegate.run(
      { task: 'rates', sources: [file], resultSchema },
      run,
      undefined,
      { callId: 'rates' }
    );
    const upstream = records.at(-1)!;
    expect(upstream.resultSchema).toEqual(resultSchema);
    expect(upstream.taskPrompt).toContain('"rate":{"type":"number"}');
    await submit('compare', [], [String(typed.delegationId)]);
    const invalid = {
      state: 'failed',
      failure: { code: 'result_schema_invalid', message: '$.rate: expected a number' }
    };
    Object.assign(upstream, invalid);
    await host.advance();
    const repair = records.at(-1)!;
    expect(repair.taskPrompt).toContain('$.rate: expected a number');
    expect(repair.resultSchema).toEqual(resultSchema);
    host = new LocalRevisionTasks(options);
    await host.initialize();
    await host.advance();
    expect(records.at(-1)).toBe(repair);
    Object.assign(repair, { state: 'settled', resultValid: true, result: { rate: 92 } });
    await host.advance();
    expect(records.at(-1)?.context.inputs.dependencyResults).toEqual([
      { id: typed.delegationId, result: { rate: 92 } }
    ]);
    await delegate.run({ task: 'rates', sources: [file], resultSchema }, run, undefined, {
      callId: 'unrecoverable'
    });
    Object.assign(records.at(-1)!, invalid);
    await host.advance();
    const rejected = Object.assign(records.at(-1)!, invalid);
    await host.advance();
    expect(records.at(-1)).toBe(rejected);
    await expect(host.beforePublish(run)).rejects.toThrow('$.rate: expected a number');
    allowFile = false;
    docVersion++;
    await host.advance();
    const latest = (await host.results(run)).tasks;
    expect(latest.find((t) => t.id === a.delegationId)).toMatchObject({
      result: null,
      state: 'failed'
    });
    expect(latest.find((t) => t.id === b.delegationId)).toMatchObject({
      result: null,
      state: 'failed'
    });
    expect(records.filter((r) => r.taskPrompt === 'references')).toHaveLength(2);
    await expect(host.publicationSources(run)).rejects.toThrow();
    expect(options.sessions.appendEvents).toHaveBeenCalled();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

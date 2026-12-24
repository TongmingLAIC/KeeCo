import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  AgentRunService,
  PgMirroringSessionLedgerQueries,
  SqliteRunStore,
  type CallRecord,
  type RunStore
} from '@keeco/agent-runtime';
import type { ExecutionCommand } from '@keeco/contracts';
import { createAgentRunSessionExecutionPort, NativeAgentTools } from '@keeco/execution-plane';
import { SessionService, migrateSqliteSessions } from '@keeco/session';
import type { MemoryCommands } from '@keeco/memory';
import { wireProbeCommand } from './execution-binding/fixtures.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { unmigratedSessionStore } from './helpers/unmigrated-session-store.js';
import { localAdmissionRunPort, localSessionAdmission } from './helpers/local-stores.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function openLedgers() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-retired-memory-'));
  roots.push(root);
  const database = await SqliteDatabase.open(join(root, 'owner.db'));
  const runs = await SqliteRunStore.open(database, {
    sessions: new PgMirroringSessionLedgerQueries(database)
  });
  const sessions = unmigratedSessionStore(database);
  const migrate = database.migrate.bind(database);
  const legacy = vi
    .spyOn(database, 'migrate')
    .mockImplementation(async (domain, version, steps) => {
      if (domain !== 'session-companion-run-retirement') await migrate(domain, version, steps);
    });
  try {
    await migrateSqliteSessions(database);
  } finally {
    legacy.mockRestore();
  }
  return { database, runs, sessions };
}

async function writeTool(revoked: boolean) {
  const { run } = await evidenceFixture();
  run.status = 'running';
  run.leaseGeneration = 1;
  run.binding = {
    ...run.binding!,
    closureDigest: 'sealed',
    tools: [
      { capability: 'memory.write', capabilityVersion: '1.0.0', plugin: null, operations: [] }
    ]
  };
  const command = vi.fn<MemoryCommands['command']>(async () => ({
    id: newEntityId(),
    revision: 1,
    replayed: false
  }));
  const store = {
    getRun: async () => run,
    revalidateSessionRun: async () =>
      revoked
        ? { ok: false, reason: 'session_authorization_revoked', message: '会话执行授权已失效。' }
        : { ok: true },
    listCalls: async () =>
      [
        {
          id: 'call_probe0000001',
          capabilityId: 'memory.write',
          generation: 1,
          input: { scope: 'project', text: 'project note' }
        }
      ] as unknown as CallRecord[]
  } as unknown as RunStore;
  const tools = new NativeAgentTools({ store, memoryCommands: () => ({ command }) });
  return { run, command, tools };
}

it('blocks native calls when Session authority is revoked in either execution path', async () => {
  const stamped = await writeTool(true);
  try {
    await expect(
      stamped.tools.invokeTool(
        'memory.write',
        { scope: 'personal', text: 'mine' },
        stamped.run,
        undefined,
        { callId: newEntityId() }
      )
    ).rejects.toThrow('session_authorization_revoked');
    const refused = await stamped.tools.execute({
      ...wireProbeCommand({
        attemptId: 'att_probe0000001',
        capabilityId: 'memory.write',
        input: {
          invocation: {
            callId: 'call_probe0000001',
            attemptId: 'att_probe0000001',
            generation: 1,
            bindingDigest: 'sealed',
            runId: stamped.run.id,
            principal: {
              tenantId: stamped.run.tenantId,
              workspaceId: stamped.run.workspaceId,
              subjectId: stamped.run.input.principal?.subject.id,
              subjectKind: stamped.run.input.principal?.subject.kind
            }
          }
        }
      }),
      capabilityVersion: '1.0.0'
    } satisfies ExecutionCommand);
    expect(refused).toMatchObject({
      outcome: 'failed',
      error: { message: 'session_authorization_revoked' }
    });
    expect(stamped.command).not.toHaveBeenCalled();
  } finally {
    await stamped.tools.close();
  }

  const open = await writeTool(false);
  try {
    await expect(
      open.tools.invokeTool(
        'memory.write',
        { scope: 'project', text: 'project note' },
        open.run,
        undefined,
        { callId: newEntityId() }
      )
    ).resolves.toMatchObject({ saved: true });
    expect(open.command.mock.calls[0]?.[1]).toMatchObject({ scope: 'project' });
  } finally {
    await open.tools.close();
  }
});

it('revokes legacy Run bindings at upgrade and cancels pending work through Session reconciliation', async () => {
  const { database, runs, sessions } = await openLedgers();
  const tenantId = newEntityId();
  const workspaceId = newEntityId();
  const ownerId = newEntityId();
  const sessionId = newEntityId();
  const now = new Date('2026-11-29T08:00:00.000Z');
  const session = await sessions.createSession({
    sessionId,
    tenantId,
    workspaceId,
    ownerType: 'human',
    ownerId,
    title: 'reserved',
    now
  });
  await database.query(
    `INSERT INTO session_aliases (tenant_id, source_kind, source_id, session_id, created_at)
     VALUES (?, 'personal-companion', ?, ?, ?)`,
    [tenantId, ownerId, sessionId, now.toISOString()]
  );
  const ceilings = [
    { companionPolicy: { accountId: ownerId, revision: 1 } },
    null,
    { companionPolicy: null },
    { companionPolicy: 'retired' },
    { companionPolicy: [] },
    { trigger: 'companion-greeting' },
    { trigger: 'meeting-research' },
    { trigger: 'companion-greeting' }
  ];
  for (const [index, ceiling] of ceilings.entries()) {
    await database.query(
      `INSERT INTO session_inputs
        (id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,
         content,attachment_version_ids,status,created_at,updated_at)
       VALUES (?,?,?,?, ?,?,?,?,?, '[]', 'accepted', ?, ?)`,
      [
        newEntityId(),
        sessionId,
        tenantId,
        index + 1,
        index === 5 || index === 6 ? 'service' : 'human',
        index === 5 || index === 6 ? sessionId : ownerId,
        JSON.stringify(ceiling),
        'advance',
        '{}',
        now.toISOString(),
        now.toISOString()
      ]
    );
  }
  const insertRun = async (
    id: string,
    sourceInputSeq: number,
    answeringInputSeq: number | null
  ) => {
    await database.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,session_stop_epoch,run_role)
       VALUES (?,?,?,'test',?,?,?,?,'{}','{}',1,'null','null',?,?,?,?,'root')`,
      [
        id,
        tenantId,
        workspaceId,
        id,
        id,
        id === 'stamped' ? 'pending' : 'succeeded',
        JSON.stringify({
          principal: {
            tenantId,
            workspaceId,
            subject: { kind: 'user', id: ownerId },
            source: 'http-session'
          },
          sessionContext: { sessionId, sourceInputSeq, answeringInputSeq }
        }),
        now.toISOString(),
        now.toISOString(),
        sessionId,
        session.stopEpoch
      ]
    );
  };
  await insertRun('stamped', 1, null);
  await insertRun('answer-plain', 1, 2);
  await insertRun('answer-stamped', 2, 1);
  await insertRun('null-policy', 3, null);
  await insertRun('string-policy', 4, null);
  await insertRun('array-policy', 5, null);
  await insertRun('missing-input', 99, null);
  await insertRun('greeting', 6, null);
  await insertRun('meeting', 7, null);
  await insertRun('human-trigger', 8, null);
  await insertRun('answer-greeting', 7, 6);
  await insertRun('answer-meeting', 6, 7);
  await database.query(
    `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,run_role)
     VALUES ('no-context',?,?,'test','no-context','no-context','succeeded','{}','{}','{}',1,'null','null',?,?,?,'root')`,
    [tenantId, workspaceId, now.toISOString(), now.toISOString(), sessionId]
  );

  await expect(runs.revalidateSessionRun('stamped')).resolves.toEqual({ ok: true });
  const migrate = database.migrate.bind(database);
  const legacy = vi
    .spyOn(database, 'migrate')
    .mockImplementation(async (domain, version, steps) => {
      if (domain !== 'session-companion-run-retirement' || version <= 1)
        await migrate(domain, version, steps);
    });
  try {
    await migrateSqliteSessions(database);
  } finally {
    legacy.mockRestore();
  }
  await expect(runs.revalidateSessionRun('greeting')).resolves.toEqual({ ok: true });

  await migrateSqliteSessions(database);
  await migrateSqliteSessions(database);
  await expect(
    sessions.bindRun(
      { tenantId },
      { sessionId, runId: 'stamped', runRole: 'root', stopEpoch: session.stopEpoch },
      now
    )
  ).resolves.toMatchObject({ outcome: 'bound' });
  for (const revoked of ['stamped', 'answer-stamped', 'greeting', 'answer-greeting']) {
    await expect(runs.revalidateSessionRun(revoked)).resolves.toMatchObject({
      ok: false,
      reason: 'session_authorization_revoked'
    });
  }
  for (const allowed of [
    'answer-plain',
    'null-policy',
    'string-policy',
    'array-policy',
    'missing-input',
    'meeting',
    'human-trigger',
    'answer-meeting'
  ])
    await expect(runs.revalidateSessionRun(allowed)).resolves.toEqual({ ok: true });
  await expect(runs.revalidateSessionRun('no-context')).resolves.toMatchObject({
    ok: false,
    reason: 'session_authorization_missing'
  });
  await expect(runs.revalidateSessionRun('absent-run')).resolves.toMatchObject({
    ok: false,
    reason: 'run_missing'
  });

  const executor = new AgentRunService({
    authority: 'test',
    scope: { tenantId, workspaceId },
    store: runs,
    targets: [],
    now: () => now
  });
  const service = new SessionService({
    store: sessions,
    admission: localSessionAdmission(database, localAdmissionRunPort(database)),
    execution: createAgentRunSessionExecutionPort({
      recordedResults: recordedResultFacts,
      workspaceId,
      runStore: runs,
      runs: executor,
      nativeTools: []
    })
  });
  await service.reconcileAuthorization({ tenantId }, sessionId);
  await service.reconcileAuthorization({ tenantId }, sessionId);
  expect(await runs.getRun('stamped')).toMatchObject({ status: 'canceled' });
  expect(await runs.getRun('answer-stamped')).toMatchObject({ status: 'succeeded' });
  expect(await runs.getRun('greeting')).toMatchObject({ status: 'succeeded' });
  const { events } = await sessions.listEvents({ tenantId }, sessionId, { limit: 20 });
  expect(events.map(({ type, payload }) => ({ type, payload }))).toEqual([
    {
      type: 'run.authorization_revoked',
      payload: { runId: 'stamped', reason: 'session_authorization_revoked' }
    }
  ]);
  await database.close();
});

it('retires stamped delegations and fences attached and unattached children without deleting results', async () => {
  const { database, sessions } = await openLedgers();
  try {
    const tenantId = newEntityId();
    const workspaceId = newEntityId();
    const sessionId = newEntityId();
    const ownerId = newEntityId();
    const parentRunId = newEntityId();
    const now = new Date('2026-11-29T08:00:00.000Z');
    const session = await sessions.createSession({
      sessionId,
      tenantId,
      workspaceId,
      ownerType: 'human',
      ownerId,
      title: 'delegation history',
      now
    });
    const cases = [
      { state: 'pending', attached: false, stamped: true },
      { state: 'waiting_question', attached: true, stamped: true },
      { state: 'settled', attached: true, stamped: true },
      { state: 'pending', attached: false, stamped: false }
    ].map((entry) => ({ ...entry, id: newEntityId(), runId: newEntityId() }));
    for (const entry of cases) {
      await database.query(
        `INSERT INTO session_delegations
          (id,tenant_id,session_id,parent_run_id,child_run_id,kind,task_prompt,result_schema,context,
           depth,state,result,created_by_type,created_by_id,authority_ceiling,created_at,updated_at)
         VALUES (?,?,?,?,?,'task','keep prompt','{}','{}',1,?,?,'human',?,?,?,?)`,
        [
          entry.id,
          tenantId,
          sessionId,
          parentRunId,
          entry.attached ? entry.runId : null,
          entry.state,
          entry.state === 'settled' ? '{"text":"keep result"}' : null,
          ownerId,
          JSON.stringify(entry.stamped ? { companionPolicy: { ownerId, revision: 1 } } : {}),
          now.toISOString(),
          now.toISOString()
        ]
      );
      if (entry.state !== 'settled')
        await database.query(
          `INSERT INTO session_delegation_resources (tenant_id,session_id,resource_key,delegation_id)
           VALUES (?,?,?,?)`,
          [tenantId, sessionId, 'test:' + entry.id, entry.id]
        );
      await database.query(
        `INSERT INTO agent_runs
          (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,
           usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,
           session_stop_epoch,parent_run_id,run_role)
         VALUES (?,?,?,'test',?,?,?,'{}','{}','{}',1,'null','null',?,?,?,?,?,'child')`,
        [
          entry.runId,
          tenantId,
          workspaceId,
          'delegation:' + entry.id,
          entry.id,
          entry.state === 'settled' ? 'succeeded' : 'pending',
          now.toISOString(),
          now.toISOString(),
          sessionId,
          session.stopEpoch,
          parentRunId
        ]
      );
    }

    await migrateSqliteSessions(database);
    await migrateSqliteSessions(database);
    for (const entry of cases) {
      const canceled = entry.stamped && entry.state !== 'settled';
      const { rows } = await database.query(
        `SELECT state,result,task_prompt,
                (SELECT released_at IS NOT NULL FROM session_delegation_resources r
                 WHERE r.delegation_id=d.id) AS released
         FROM session_delegations d WHERE d.id=?`,
        [entry.id]
      );
      expect(rows[0]).toMatchObject({
        state: canceled ? 'canceled' : entry.state,
        result: entry.state === 'settled' ? '{"text":"keep result"}' : null,
        task_prompt: 'keep prompt',
        released: entry.state === 'settled' ? null : Number(canceled)
      });
      const stamps = await database.query(
        `SELECT d.updated_at,r.released_at FROM session_delegations d
         LEFT JOIN session_delegation_resources r ON r.delegation_id=d.id WHERE d.id=?`,
        [entry.id]
      );
      for (const stamp of Object.values(stamps.rows[0]!))
        if (stamp !== null) expect(stamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      const child = await database.query('SELECT session_stop_epoch FROM agent_runs WHERE id=?', [
        entry.runId
      ]);
      expect(child.rows[0]?.['session_stop_epoch']).toBe(entry.stamped ? null : session.stopEpoch);
    }
  } finally {
    await database.close();
  }
});

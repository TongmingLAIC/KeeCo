import { sqliteEngine } from '@keeco/storage';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { openSqliteProjects } from '@keeco/session';
import {
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  buildExecutionBinding,
  sessionToolEvidence,
  type RunRecord
} from '@keeco/agent-runtime';
import { memoryTools } from '@keeco/plugins/memory';
import { agentRuntimeTools } from '@keeco/plugins/sessions';
import {
  NativeAgentTools,
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  SessionEvidenceReader,
  SessionModelMessages,
  SqlSessionMessageEvidenceSource,
  nativeSessionHistoryContext,
  coreMemoryRunEvidenceAuthorizer
} from '@keeco/execution-plane';
import { openLocalMemoryOwner } from '@keeco/execution-plane/memory-portable';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

// Original resource owner and real isolated local host. No model transport or responses.
it.each([
  undefined,
  'result',
  'arguments',
  'historical-result',
  'historical-arguments',
  'session-receipt',
  'session-arguments',
  'nested-session'
] as const)('validates Memory maintenance through the production reader (%s)', async (copyPart) => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-memory-maintenance-root-'));
  const key = randomBytes(32);
  const nativeOwners = new Set<NativeAgentTools>();
  const register = NativeAgentTools.prototype.registerCapabilities;
  const captureNative = vi
    .spyOn(NativeAgentTools.prototype, 'registerCapabilities')
    .mockImplementation(function (this: NativeAgentTools, ...args) {
      nativeOwners.add(this);
      return register.apply(this, args);
    });
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_memory_maintenance'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      runtime: { workspaceId: 'personal' },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  ).finally(() => captureNative.mockRestore());
  let memory: Awaited<ReturnType<typeof openLocalMemoryOwner>> | undefined;
  try {
    const owner = (await host.owners.current())!;
    const db = host.runtime.context.sqliteDatabase;
    const sessions = host.runtime.context.personalLocalSessions;
    const store = await SqliteRunStore.open(db, {
      sessions: new PgMirroringSessionLedgerQueries(db)
    });
    const ledger = localRunLedger(db);
    const proof = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: 'personal'
    });
    if (!proof.ok || !proof.facts.localOwnerAuthentication) throw new Error('owner proof missing');
    const principal = {
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user' as const, id: owner.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: proof.facts.localOwnerAuthentication
    };
    const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      skills: [],
      budget,
      tools: ['memory.read', 'agent.result', 'session.evidence.read'].map((capability) => ({
        capability,
        capabilityVersion: '1.0.0',
        plugin: null,
        operations: []
      })),
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const submit = async (
      sessionId?: string,
      sections: NonNullable<RunRecord['input']['sessionContext']>['sections'] = []
    ) => {
      const draft = await sessions.admission.createDraft(
        owner.tenantId,
        owner.userId,
        60000,
        new Date()
      );
      const accepted = await sessions.admission.accept({
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        actor: { type: 'human', id: owner.userId },
        submissionToken: draft.submissionToken,
        payloadDigest: draft.submissionToken,
        ...(sessionId ? { sessionId } : {}),
        kind: 'queue',
        content: { text: 'Read original memory' },
        now: new Date()
      });
      if (accepted.outcome !== 'accepted')
        throw new Error(`session admission: ${accepted.outcome}`);
      const id = newEntityId(),
        runtimeSessionId = newEntityId();
      await store.submitRun({
        runId: id,
        taskId: newEntityId(),
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        authority: 'isolated',
        idempotencyKey: id,
        idempotencyDigest: id,
        prompt: '',
        tools: ['memory.read', 'agent.result', 'session.evidence.read'],
        budget,
        binding,
        principal,
        history: null,
        executionKind: 'harness',
        approvalMode: 'full_access',
        now: new Date(),
        sessionAdmission: {
          sessionId: accepted.sessionId,
          inputId: accepted.inputId,
          stopEpoch: 0,
          role: 'root'
        },
        sessionContext: {
          sessionId: accepted.sessionId,
          sourceInputSeq: 1,
          answeringInputSeq: accepted.inputSeq,
          policyRevision: 0,
          digest: 'original-memory-history',
          sections
        }
      });
      expect(
        (
          await ledger.claimQueuedRun({
            runId: id,
            runtimeSessionId,
            tenantId: owner.tenantId,
            workspaceId: 'personal',
            conversationId: newEntityId(),
            publicationId: 'isolated',
            generationId: 'isolated',
            createdAt: new Date().toISOString()
          })
        ).claimed
      ).toBe(true);
      return {
        run: (await store.getRun(id))!,
        ownership: (await ledger.resolveRunForSession(runtimeSessionId))!,
        sessionId: accepted.sessionId
      };
    };
    const source = await submit();
    // Open the existing owner implementation over the same authoritative database to invoke the original native tool.
    // Maintenance below resolves the independently assembled production provider through local-entry.
    memory = await openLocalMemoryOwner({
      openStore: (authority) => openSqliteCoreMemory(db, authority),
      runs: store,
      sessions: sessions.store,
      permissions: new CapabilityPermissions(
        await SqliteCapabilityPermissionStorage.open(db, store)
      ),
      projects: await openSqliteProjects(db),
      actor: () => host.owners.current()
    });
    const actor = { user: { id: owner.userId, tenantId: owner.tenantId } };
    const scope = { kind: 'personal' as const, id: owner.ownerId };
    await memory.core.saveDocument(actor, {
      scope,
      commandId: 'original',
      memory: { text: 'Original private memory. '.repeat(20) },
      enabled: true,
      private: true
    });
    const messages = new SessionModelMessages(
      new SqlSessionMessageEvidenceSource(sqliteEngine(db)),
      ledger,
      sessions.store
    );
    let throughSeq = 0;
    const record = async (
      callId: string,
      tool: string,
      args: Record<string, unknown>,
      schema: z.ZodType | Record<string, unknown>,
      value: unknown,
      origin = source
    ) => {
      const attemptId = newEntityId();
      expect(
        await ledger.beginDispatch({
          ownership: origin.ownership,
          callId,
          attemptId,
          providerOrTool: tool,
          kind: 'tool',
          intent: {
            executionPin: { capability: tool },
            arguments: args,
            sideEffect: 'none',
            schemaDigest:
              'sha256:' +
              createHash('sha256')
                .update(
                  JSON.stringify(schema instanceof z.ZodType ? z.toJSONSchema(schema) : schema)
                )
                .digest('hex')
          }
        })
      ).toMatchObject({ state: 'new' });
      if (typeof value === 'function') value = await value();
      await ledger.recordReceipt(
        {
          runId: origin.run.id,
          callId,
          attemptId,
          providerOrTool: tool,
          kind: 'tool',
          writerFence: origin.ownership.writerFence
        },
        {
          outcome: 'succeeded',
          result: {
            isError: false,
            value,
            content: [{ type: 'text', text: JSON.stringify(value) }]
          }
        }
      );
      const reference = `native-call:${origin.run.id}:${callId}`;
      await sessions.store.foldItemEvent({ tenantId: owner.tenantId }, origin.sessionId, {
        itemId: reference,
        kind: 'call',
        parentItemId: null,
        audience: 'members',
        throughSeq: ++throughSeq,
        payload: { kind: 'tool', runId: origin.run.id, callId, tool, sourceInputSeq: 1 },
        now: new Date()
      });
      const trace = await messages.getCall(owner.tenantId, origin.sessionId, origin.run.id, callId);
      expect(trace).toBeTruthy();
      return {
        role: 'notice' as const,
        inputId: null,
        text: JSON.stringify({ traceReference: reference, trace, truncated: false })
      };
    };
    const read = memoryTools({ memory: () => memory!.provider }).find(
      (tool) => tool.id === 'memory.read'
    )!;
    const readArgs = read.schema.parse({});
    const value = await read.run(readArgs, source.run);
    expect(JSON.stringify(value)).toContain('Original private memory.');
    let section = await record('tool:memory-read', read.id, readArgs, read.schema, value);
    if (copyPart === 'result' || copyPart === 'arguments') {
      const evidence = coreMemoryRunEvidenceAuthorizer(memory.provider, store);
      const copy = agentRuntimeTools({
        store: {
          listCalls: (id) => store.listCalls(id),
          readToolEvidence: (id, callId) => store.readToolEvidence(id, callId)
        },
        catalog: { describeCapability: () => null },
        resourceRunEvidence: (_kind, ...args) => evidence.authorize(...args)
      }).find((tool) => tool.id === 'agent.result')!;
      const args = copy.schema.parse({
        callId: 'tool:memory-read',
        part: copyPart,
        offset: 1,
        maxCharacters: 30
      });
      section = await record(
        'tool:memory-copy',
        copy.id,
        args,
        copy.schema,
        await copy.run(args, source.run)
      );
    }
    expect(
      (
        await ledger.settleBridgedRun(source.run.id, {
          output: 'Read original memory',
          writerFence: source.ownership.writerFence
        })
      ).settled
    ).toBe(true);
    const access = await submit(source.sessionId, [section]);
    const observed = new Set<SessionEvidenceReader>();
    const originalRead = SessionEvidenceReader.prototype.readMany;
    const spy = vi.spyOn(SessionEvidenceReader.prototype, 'readMany').mockImplementation(function (
      this: SessionEvidenceReader,
      ...args
    ) {
      observed.add(this);
      return originalRead.apply(this, args);
    });
    try {
      await nativeSessionHistoryContext(store, host.runtime.agentContext).assemble({
        runId: access.run.id,
        snapshot: access.run.input.sessionContext!,
        tools: []
      });
    } finally {
      spy.mockRestore();
    }
    expect(observed.size).toBe(1);
    const reader = [...observed][0]!;
    if (copyPart && !['result', 'arguments'].includes(copyPart)) {
      const modes =
        copyPart === 'nested-session' ? ['historical-result', 'session-receipt'] : [copyPart];
      let current = access;
      for (const [index, mode] of modes.entries()) {
        const callId = `tool:history-copy-${index}`;
        if (mode.startsWith('historical-')) {
          const part = mode === 'historical-result' ? 'result' : 'arguments';
          const copy = agentRuntimeTools({
            store: {
              listCalls: (id) => store.listCalls(id),
              readToolEvidence: (id, call) => store.readToolEvidence(id, call)
            },
            catalog: { describeCapability: () => null },
            historicalResult: (...args) => reader.readCallResult(...args)
          }).find((tool) => tool.id === 'agent.result')!;
          const args = copy.schema.parse({
            callId: 'tool:memory-read',
            part,
            offset: 1,
            maxCharacters: 30
          });
          section = await record(
            callId,
            copy.id,
            args,
            copy.schema,
            async () => {
              const result = await copy.run(args, current.run);
              expect(result).toMatchObject({
                historical: true,
                sourceRunId: source.run.id,
                part
              });
              return result;
            },
            current
          );
        } else {
          expect(nativeOwners.size).toBe(1);
          const native = [...nativeOwners][0]!;
          const selected = sessionToolEvidence(current.run.input.sessionContext!.sections)[0]!;
          const spec = native.toolSpecs().find((tool) => tool.id === 'session.evidence.read')!;
          const args = {
            reference: selected.reference,
            digest: selected.digest,
            part: mode === 'session-arguments' ? 'arguments' : 'receipt',
            offset: 1,
            maxCharacters: 30
          };
          section = await record(
            callId,
            spec.id,
            args,
            spec.schema,
            async () => {
              const result = await native.invokeTool(spec.id, args, current.run, undefined, {
                callId
              });
              expect(result).toMatchObject({
                reference: selected.reference,
                digest: selected.digest
              });
              return result;
            },
            current
          );
        }
        expect(
          (
            await ledger.settleBridgedRun(current.run.id, {
              output: 'Read original memory history',
              writerFence: current.ownership.writerFence
            })
          ).settled
        ).toBe(true);
        current = await submit(source.sessionId, [section]);
        await nativeSessionHistoryContext(store, host.runtime.agentContext).assemble({
          runId: current.run.id,
          snapshot: current.run.input.sessionContext!,
          tools: []
        });
      }
    }
    const request = {
      purpose: 'session-compaction' as const,
      principal,
      sessionId: source.sessionId,
      audience: 'members' as const,
      snapshotDigest: 'original-memory-history',
      sections: [section]
    };
    const count = (await db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n;
    const originalReceipt = await store.readToolEvidence(source.run.id, 'tool:memory-read');
    await reader.validateMaintenance(request);
    const member = newEntityId();
    await sessions.store.addMembership({
      tenantId: owner.tenantId,
      sessionId: source.sessionId,
      principalType: 'human',
      principalId: member,
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    await expect(reader.validateMaintenance(request)).rejects.toThrow();
    expect(
      (
        await sessions.store.removeMembership(
          { tenantId: owner.tenantId },
          source.sessionId,
          'human',
          member,
          new Date()
        )
      ).outcome
    ).toBe('removed');
    await reader.validateMaintenance(request);
    await memory.core.saveDocument(actor, {
      scope,
      commandId: 'update',
      memory: { text: 'Current replacement' },
      enabled: false,
      private: true
    });
    await reader.validateMaintenance(request);
    expect(
      (
        await memory.provider.readMaterials({
          tenantId: owner.tenantId,
          userId: owner.userId,
          sessionId: source.sessionId
        })
      ).materials
    ).toEqual([]);
    await memory.core.forget(actor, { scope, commandId: 'forget' });
    await reader.validateMaintenance(request);
    expect(await store.readToolEvidence(source.run.id, 'tool:memory-read')).toEqual(
      originalReceipt
    );
    const currentProof = await (
      await openSqliteAuthorityCeilingSource(db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: 'personal'
    });
    if (!currentProof.ok || !currentProof.facts.localOwnerAuthentication)
      throw new Error('owner proof missing');
    await reader.validateMaintenance({
      ...request,
      principal: {
        ...principal,
        localOwnerAuthentication: currentProof.facts.localOwnerAuthentication
      }
    });
    await host.runtime.context.memory.release();
    await expect(reader.validateMaintenance(request)).rejects.toThrow(
      'memory_maintenance_owner_unavailable'
    );
    expect((await store.getRun(source.run.id))!.binding).toEqual(binding);
    expect((await store.getRun(source.run.id))!.status).toBe('succeeded');
    expect((await db.query('SELECT COUNT(*) AS n FROM agent_runs')).rows[0]!.n).toBe(count);
  } finally {
    await memory?.dispose();
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});

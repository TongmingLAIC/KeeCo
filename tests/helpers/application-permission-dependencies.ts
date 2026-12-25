import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { sqliteEngine } from '@keeco/storage';
import { hostPluginBinding, setHostPluginEnabled, hostPluginScope } from './host-plugin.js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import {
  SqliteRunStore,
  PgMirroringSessionLedgerQueries,
  buildExecutionBinding,
  sessionToolEvidence,
  type RunRecord
} from '@keeco/agent-runtime';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  SessionModelMessages,
  SqlSessionMessageEvidenceSource,
  type SystemCapability,
  type ApplicationDependencyResolver,
  type ApplicationDependencyParent
} from '@keeco/execution-plane';
import {
  SqliteApplicationPermissionDeclarations,
  type ApplicationPermissionScope
} from '@keeco/execution-plane';
import { SessionEvidenceReader, type SessionEvidenceOptions } from '@keeco/execution-plane';
import { dataChatCapabilities } from '@keeco/plugins/data';
import { dataSourceEvidenceSchema } from '@keeco/plugins/data/host/source-evidence';
import { agentRuntimeTools, SessionContextService } from '@keeco/plugins/sessions';
import { startPersonalLocal } from './warm-personal-local.js';
import { localRunLedger } from '../../apps/api/src/local-run-ledger.js';

export async function fixture(
  dynamic = false,
  recorded?: ApplicationDependencyResolver['recorded'],
  dependencyCount = 1,
  executing?: ApplicationDependencyResolver['executing'],
  history?: {
    resolve?: ApplicationDependencyResolver['historical'];
    maintenance?: ApplicationDependencyResolver['maintenance'];
    capability?: string;
    arguments?: Record<string, unknown>;
    realData?: boolean;
  }
) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-application-dependencies-'));
  const key = randomBytes(32);
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_dependencies'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      ...(history?.realData ? { runtime: { workspaceId: 'personal' } } : {})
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
  );
  try {
    const owner = (await host.owners.current())!,
      db = host.runtime.context.sqliteDatabase,
      apps = host.runtime.context.pluginResources;
    const rootInstallations = new Map<string, string>();
    const rootPermission = async (
      domain: 'data' | 'documents',
      _capabilities: string[],
      enabled: boolean
    ) => {
      const installationId =
        rootInstallations.get(domain) ?? (await hostPluginBinding(host, domain)).installationId;
      rootInstallations.set(domain, installationId);
      await setHostPluginEnabled(host, installationId, enabled);
    };
    const store = await SqliteRunStore.open(
      db,
      history ? { sessions: new PgMirroringSessionLedgerQueries(db) } : undefined
    );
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
    const budget = {
      maxCalls: 10,
      maxAttemptsPerCall: 2,
      runDeadlineMs: dependencyCount > 1 ? 180_000 : 60_000
    };
    const capability = history?.capability ?? (dynamic ? 'data.query' : 'data.ingest');
    const capabilities = [
      capability,
      'workspace.files.read',
      ...(history?.realData ? ['agent.result'] : [])
    ];
    const data = await hostPluginBinding(host, 'data');
    const composition = history?.realData
      ? await host.runtime.context.dataPluginHost.service.compose(principal, {
          cordis: { sourceNamespace: 'keeco-data', packageKey: 'keeco-data' },
          operations: [capability]
        })
      : undefined;
    const workspaceInstallation = await hostPluginBinding(host, 'sessions');
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      skills: [],
      budget,
      tools: capabilities.map((capability) => ({
        capability,
        capabilityVersion: '1.0.0',
        plugin: null,
        ...(capability === 'workspace.files.read' ? { component: workspaceInstallation } : {}),
        operations: []
      })),
      ...(composition ? { pluginComposition: composition.composition } : {}),
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const runId = newEntityId();
    const sessions = host.runtime.context.personalLocalSessions;
    const admit = async (sessionId?: string) => {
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
        content: { text: 'Read original source evidence' },
        now: new Date()
      });
      if (accepted.outcome !== 'accepted')
        throw new Error(`session admission: ${accepted.outcome}`);
      return accepted;
    };
    const session = history ? await admit() : undefined;
    await store.submitRun({
      ...(session
        ? {
            sessionAdmission: {
              sessionId: session.sessionId,
              inputId: session.inputId,
              stopEpoch: 0,
              role: 'root' as const
            },
            sessionContext: {
              sessionId: session.sessionId,
              sourceInputSeq: session.inputSeq,
              policyRevision: 0,
              digest: 'isolated-original-history',
              sections: []
            }
          }
        : {}),
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: capabilities,
      budget,
      binding,
      principal,
      history: null,
      executionKind: 'harness',
      approvalMode: 'full_access',
      now: new Date()
    });
    const ledger = localRunLedger(db),
      runtimeSessionId = newEntityId();
    expect(
      (
        await ledger.claimQueuedRun({
          runId,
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
    const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!,
      run = (await store.getRun(runId))!;
    await db.query('CREATE TABLE test_dependency_source(revision INTEGER NOT NULL)');
    await db.query('INSERT INTO test_dependency_source VALUES (1)');
    const dataScope = hostPluginScope(host, 'data', history?.realData ? '本机资料与数据' : 'data');
    const workspaceScope = hostPluginScope(host, 'sessions', '会话工作区');
    const currentApplicationScope = (capability: string, retained?: ApplicationPermissionScope) =>
      (capability.startsWith('data.') ? dataScope : workspaceScope).current(
        owner.ownerId,
        capability,
        retained
      );
    const declarations = await SqliteApplicationPermissionDeclarations.open(
      db,
      store,
      async (_run, capability, retained) => currentApplicationScope(capability, retained),
      [
        { ownerId: owner.ownerId, itemId: data.installationId, domain: 'data' },
        { ownerId: owner.ownerId, itemId: workspaceInstallation.installationId, domain: 'sessions' }
      ],
      dynamic || history?.resolve || history?.maintenance
        ? Object.assign(
            async (_run: Parameters<ApplicationDependencyResolver>[0], requested: string) => {
              if (!dynamic || requested !== 'data.query') return null;
              const revision = Number(
                (await db.query('SELECT revision FROM test_dependency_source')).rows[0]!.revision
              );
              return {
                dependencies: Array.from({ length: dependencyCount }, (_, index) => ({
                  capability: 'workspace.files.read',
                  arguments: {
                    path: dependencyCount === 1 ? 'reports/input.csv' : `reports/input-${index}.csv`
                  }
                })),
                sourceDigest: createHash('sha256').update(String(revision)).digest('hex'),
                withRead: <T>(task: () => Promise<T>) =>
                  db.withReadConsumerGuard(() =>
                    db.withCommitGuard(
                      [
                        {
                          sql: 'SELECT 1 FROM test_dependency_source WHERE revision=?',
                          params: [revision],
                          expectRows: 1,
                          beforeCommit: true
                        }
                      ],
                      task
                    )
                  )
              };
            },
            recorded ? { recorded } : {},
            executing ? { executing } : {},
            history?.resolve ? { historical: history.resolve } : {},
            history?.maintenance ? { maintenance: history.maintenance } : {}
          )
        : undefined,
      history?.maintenance
        ? async (_request, capability, retained) => currentApplicationScope(capability, retained)
        : undefined
    );
    declarations.bindInstallationPredicates((capability, scope) =>
      capability.startsWith('data.')
        ? dataScope.predicates(capability, scope)
        : workspaceScope.predicates(capability, scope)
    );
    const catalog = [
      ...host.runtime.harness.capabilityCatalog.list(),
      ...dataChatCapabilities
        .map((c) => ({
          id: c.id,
          capability: c.id,
          title:
            history?.realData && typeof c.display?.operation === 'string'
              ? c.display.operation
              : c.id,
          ...(history?.realData ? { description: c.display?.summary ?? '' } : {}),
          domain: '数据',
          sideEffect: c.sideEffect,
          schema: c.inputSchema!,
          registered: true
        }))
        .filter(
          (c) =>
            !history?.realData ||
            !host.runtime.harness.capabilityCatalog
              .list()
              .some((registered) => registered.id === c.id)
        ),
      {
        id: 'sessions.files.read',
        capability: 'sessions.files.read',
        title: '读取工作区文件',
        domain: '会话',
        sideEffect: 'none' as const,
        schema: { type: 'object', properties: {} },
        registered: true
      }
    ];
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, store),
      () => catalog
    );
    permissions.attachApplications(declarations);
    const reference = {
      kind: 'native-tool-preparation' as const,
      runId,
      runtimeSessionId,
      writerFence: ownership.writerFence,
      callId: 'tool:ingest',
      generation: run.leaseGeneration,
      bindingDigest: binding.closureDigest
    };
    const args =
        history?.arguments ??
        (dynamic ? { question: 'Read selected source' } : { projectPath: 'reports/input.csv' }),
      leaf = { path: 'reports/input.csv' };
    const offer = (await permissions.offer(run, capability, args))!;
    expect(
      offer,
      JSON.stringify({
        definition: permissions.definition(capability, run),
        context: await permissions.contexts(owner.userId, capability)
      })
    ).toBeTruthy();
    const define = (capability: string): SystemCapability => {
      const definition = permissions.definition(capability, run);
      if (!definition || !('sideEffect' in definition) || !('schema' in definition))
        throw new Error('Registered tool definition missing');
      return definition;
    };
    const grant = async (mode: 'allow' | 'deny') => {
      await setHostPluginEnabled(host, workspaceInstallation.installationId, mode === 'allow');
    };
    const prepare = () =>
      permissions.declareApplicationCall(reference, run, capability, args, offer);
    const dispatch = async (callId = reference.callId) => {
      const attemptId = `tool:${run.id}:${callId.slice('tool:'.length)}`,
        definition = define(capability);
      expect(
        await ledger.beginDispatch({
          ownership,
          callId,
          attemptId,
          providerOrTool: capability,
          kind: 'tool',
          intent: {
            executionPin: { capability: capability },
            arguments: args,
            sideEffect: definition.sideEffect,
            schemaDigest:
              'sha256:' +
              createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
          }
        })
      ).toMatchObject({ state: 'new' });
      return {
        kind: 'executing' as const,
        callId,
        attemptId,
        generation: run.leaseGeneration,
        bindingDigest: binding.closureDigest
      };
    };
    const nextRun = async (
      sections: NonNullable<RunRecord['input']['sessionContext']>['sections']
    ) => {
      if (!session) throw new Error('session fixture required');
      const accepted = await admit(session.sessionId);
      const nextId = newEntityId(),
        nextBudget = { ...budget, maxCalls: 11 };
      const nextBinding = buildExecutionBinding({
        principal,
        agent: null,
        model: null,
        skills: [],
        budget: nextBudget,
        tools: capabilities.map((capability) => ({
          capability,
          capabilityVersion: '1.0.0',
          plugin: null,
          ...(capability === 'workspace.files.read' ? { component: workspaceInstallation } : {}),
          operations: []
        })),
        ...(composition ? { pluginComposition: composition.composition } : {}),
        targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
        compilerVersion: 'execution-binding-compiler/v1'
      });
      await store.submitRun({
        sessionAdmission: {
          sessionId: session.sessionId,
          inputId: accepted.inputId,
          stopEpoch: 0,
          role: 'root'
        },
        sessionContext: {
          sessionId: session.sessionId,
          sourceInputSeq: session.inputSeq,
          answeringInputSeq: accepted.inputSeq,
          policyRevision: 0,
          digest: 'isolated-later-history',
          sections
        },
        runId: nextId,
        taskId: newEntityId(),
        tenantId: owner.tenantId,
        workspaceId: 'personal',
        authority: 'isolated',
        idempotencyKey: nextId,
        idempotencyDigest: nextId,
        prompt: '',
        tools: capabilities,
        budget: nextBudget,
        binding: nextBinding,
        principal,
        history: null,
        executionKind: 'harness',
        approvalMode: 'full_access',
        now: new Date()
      });
      expect(
        (
          await ledger.claimQueuedRun({
            runId: nextId,
            runtimeSessionId: newEntityId(),
            tenantId: owner.tenantId,
            workspaceId: 'personal',
            conversationId: newEntityId(),
            publicationId: 'isolated',
            generationId: 'isolated',
            createdAt: new Date().toISOString()
          })
        ).claimed
      ).toBe(true);
      return (await store.getRun(nextId))!;
    };
    return {
      sessions,
      nextRun,
      capability,
      host,
      rootPermission,
      db,
      apps,
      store,
      ledger,
      ownership,
      owner,
      run,
      reference,
      args,
      leaf,
      offer,
      permissions,
      declarations,
      define,
      grant,
      prepare,
      dispatch,
      data,
      workspaceInstallation,
      catalog,
      close: async () => {
        await host.close();
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    };
  } catch (error) {
    await host.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw error;
  }
}

export async function historicalFixture(
  resolve?: ApplicationDependencyResolver['historical'],
  declare = true,
  mode:
    | 'dynamic'
    | 'static-file'
    | 'static-metadata'
    | 'legacy-dynamic'
    | 'project-file-static'
    | 'project-file-dynamic'
    | 'missing-static'
    | 'root-metadata'
    | 'root-content' = 'dynamic',
  copyPart?: 'result' | 'arguments',
  automaticSummary: boolean | 'twice' = false,
  maintenance?: ApplicationDependencyResolver['maintenance']
) {
  const legacyFile = mode === 'project-file-static' || mode === 'project-file-dynamic';
  const dynamic = mode === 'dynamic' || mode === 'project-file-dynamic';
  const capability =
    mode === 'root-content'
      ? 'data.addText'
      : mode === 'root-metadata'
        ? 'data.collection.list'
        : mode === 'static-metadata'
          ? 'data.methods.search'
          : dynamic || mode === 'legacy-dynamic'
            ? 'data.query'
            : 'data.ingest';
  const args =
    capability === 'data.addText'
      ? { name: 'Original history', text: 'Original historical attachment bytes. '.repeat(8) }
      : capability === 'data.collection.list'
        ? {}
        : capability === 'data.methods.search'
          ? { query: '', offset: 0, limit: 20 }
          : capability === 'data.query'
            ? { question: 'Read selected source' }
            : { projectPath: 'reports/input.csv' };
  const f = await fixture(dynamic, undefined, 1, undefined, {
    resolve,
    maintenance,
    capability,
    arguments: args,
    realData: mode === 'root-metadata' || mode === 'root-content'
  });
  try {
    await f.grant('allow');
    if (mode === 'root-metadata' || mode === 'root-content') {
      await f.rootPermission('data', [capability], true);
      if (mode === 'root-content') await f.rootPermission('documents', ['documents.read'], true);
    }
    if (declare) await f.prepare();
    let callId = f.reference.callId;
    if (mode === 'missing-static' || legacyFile) {
      const [original] = await f.declarations.list(f.owner.ownerId, 'builtin:assistant');
      const { dependencies, ...parent } = original!;
      const legacy = {
        ...parent,
        id: newEntityId(),
        callId: 'tool:legacy-static',
        ...(legacyFile
          ? {
              dependencies: dependencies!.map((dependency) => ({
                ...dependency,
                capability: 'project.files.read'
              }))
            }
          : {})
      };
      await f.db.query(
        'INSERT INTO capability_call_declarations(id,owner_id,run_id,call_id,generation,binding_digest,writer_digest,capability,executor_key,record_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          legacy.id,
          legacy.ownerId,
          legacy.runId,
          legacy.callId,
          legacy.generation,
          legacy.bindingDigest,
          legacy.writerDigest,
          legacy.capability,
          legacy.executorKey,
          JSON.stringify(legacy)
        ]
      );
      callId = legacy.callId;
    }
    const origin = await f.dispatch(callId);
    let value: Record<string, unknown> = { originalRevision: 1 };
    if (mode === 'root-metadata' || mode === 'root-content') {
      const result = await f.host.runtime.context.dataPluginHost.service.target.execute({
        callId: origin.callId,
        attemptId: origin.attemptId,
        leaseGeneration: f.run.leaseGeneration,
        capabilityId: capability,
        capabilityVersion: '1.0.0',
        idempotencyKey: origin.callId,
        deadlineMs: 30000,
        input: {
          ...args,
          invocation: {
            runId: f.run.id,
            callId: origin.callId,
            attemptId: origin.attemptId,
            bindingDigest: f.run.binding!.closureDigest,
            generation: f.run.leaseGeneration
          }
        },
        authorization: {
          tenantId: f.owner.tenantId,
          workspaceId: 'personal',
          subject: `user:${f.owner.userId}`,
          grants: []
        },
        target: { id: 'keeco-data-chat', kind: 'local-trusted' }
      });
      expect(result, JSON.stringify(result)).toMatchObject({ outcome: 'succeeded' });
      if (result.outcome !== 'succeeded') throw new Error('actual Data execution failed');
      value = result.output as Record<string, unknown>;
      expect(value.dataSourceEvidence).toMatchObject({
        coverage: mode === 'root-metadata' ? 'metadata-only' : 'sources',
        invocation: { operationId: f.run.id }
      });
    }
    await f.ledger.recordReceipt(
      {
        runId: f.run.id,
        callId: origin.callId,
        attemptId: origin.attemptId,
        providerOrTool: f.capability,
        kind: 'tool',
        writerFence: f.ownership.writerFence
      },
      {
        outcome: 'succeeded',
        result: { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] }
      }
    );
    let copyCallId: string | undefined;
    let copyValue: Record<string, unknown> | undefined;
    if (copyPart) {
      const readback = agentRuntimeTools({
        store: {
          listCalls: (runId) => f.store.listCalls(runId),
          readToolEvidence: (runId, callId) => f.store.readToolEvidence(runId, callId)
        },
        catalog: { describeCapability: () => null },
        resourceRunEvidence: (_owner, ...args) =>
          f.host.runtime.context.dataPluginHost.service.authorizeRunResult(...args)
      }).find((tool) => tool.id === 'agent.result')!;
      const parameters = readback.schema.parse({
        callId: origin.callId,
        part: copyPart,
        offset: 1,
        maxCharacters: 30
      });
      copyValue = (await readback.run(parameters, f.run)) as Record<string, unknown>;
      copyCallId = 'tool:readback';
      const attemptId = newEntityId();
      expect(
        await f.ledger.beginDispatch({
          ownership: f.ownership,
          callId: copyCallId,
          attemptId,
          providerOrTool: 'agent.result',
          kind: 'tool',
          intent: {
            executionPin: { capability: 'agent.result' },
            schemaDigest:
              'sha256:' +
              createHash('sha256')
                .update(JSON.stringify(z.toJSONSchema(readback.schema)))
                .digest('hex'),
            arguments: parameters,
            sideEffect: 'none'
          }
        })
      ).toMatchObject({ state: 'new' });
      await f.ledger.recordReceipt(
        {
          runId: f.run.id,
          callId: copyCallId,
          attemptId,
          providerOrTool: 'agent.result',
          kind: 'tool',
          writerFence: f.ownership.writerFence
        },
        {
          outcome: 'succeeded',
          result: {
            isError: false,
            value: copyValue,
            content: [{ type: 'text', text: JSON.stringify(copyValue) }]
          }
        }
      );
    }
    expect(
      (
        await f.ledger.settleBridgedRun(f.run.id, {
          output: 'original completed',
          writerFence: f.ownership.writerFence
        })
      ).settled
    ).toBe(true);
    const evidence = (await f.store.readToolEvidence(f.run.id, origin.callId))!;
    const sessionId = f.run.input.sessionContext!.sessionId;
    const messages = new SessionModelMessages(
      new SqlSessionMessageEvidenceSource(sqliteEngine(f.db)),
      f.ledger,
      f.sessions.store
    );
    const trace = await messages.getCall(f.run.tenantId, sessionId, f.run.id, origin.callId);
    expect(trace).toBeTruthy();
    const reference = `native-call:${f.run.id}:${origin.callId}`;
    await f.sessions.store.foldItemEvent({ tenantId: f.run.tenantId }, sessionId, {
      itemId: reference,
      kind: 'call',
      parentItemId: null,
      audience: 'members',
      throughSeq: 1,
      payload: {
        kind: 'tool',
        runId: f.run.id,
        callId: origin.callId,
        tool: f.capability,
        sourceInputSeq: 1
      },
      now: new Date()
    });
    const section = {
      role: 'notice' as const,
      inputId: null,
      text: JSON.stringify({ traceReference: reference, trace, truncated: false })
    };
    const source = sessionToolEvidence([section])[0]!;
    let historySection = section;
    if (copyCallId) {
      const copyReference = `native-call:${f.run.id}:${copyCallId}`;
      await f.sessions.store.foldItemEvent({ tenantId: f.run.tenantId }, sessionId, {
        itemId: copyReference,
        kind: 'call',
        parentItemId: null,
        audience: 'members',
        throughSeq: 2,
        payload: {
          kind: 'tool',
          runId: f.run.id,
          callId: copyCallId,
          tool: 'agent.result',
          sourceInputSeq: 1
        },
        now: new Date()
      });
      const copyTrace = await messages.getCall(f.run.tenantId, sessionId, f.run.id, copyCallId);
      expect(copyTrace).toBeTruthy();
      historySection = {
        ...section,
        text: JSON.stringify({ traceReference: copyReference, trace: copyTrace, truncated: false })
      };
    }
    let sections = [historySection] as NonNullable<
      RunRecord['input']['sessionContext']
    >['sections'];
    if (automaticSummary) {
      const context = new SessionContextService({
        recordedResults: recordedResultFacts,
        store: f.sessions.store,
        admission: f.sessions.admission,
        runs: {
          getRun: async (tenantId, runId) => {
            const run = await f.store.getRun(runId);
            return run?.tenantId === tenantId ? { runId, output: run.output } : null;
          },
          createContextReader: (tenantId, id) => messages.createContextReader(tenantId, id),
          getMessage: (tenantId, id, runId, callId) =>
            messages.getMessage(tenantId, id, runId, callId),
          getCall: (tenantId, id, runId, callId) => messages.getCall(tenantId, id, runId, callId)
        }
      });
      const scope = { tenantId: f.run.tenantId };
      await f.sessions.store.appendEvents(scope, sessionId, [
        {
          eventId: `receipt:${f.run.id}:${origin.callId}`,
          type: 'call.updated',
          audience: 'members',
          source: { kind: 'run', id: f.run.id, eventId: origin.callId },
          actor: { type: 'agent', id: 'builtin:assistant' },
          itemId: reference,
          payload: {
            kind: 'tool',
            runId: f.run.id,
            callId: origin.callId,
            tool: f.capability,
            sourceInputSeq: 1
          },
          occurredAt: new Date()
        }
      ]);
      if (copyCallId)
        await f.sessions.store.appendEvents(scope, sessionId, [
          {
            eventId: `receipt:${f.run.id}:${copyCallId}`,
            type: 'call.updated',
            audience: 'members',
            source: { kind: 'run', id: f.run.id, eventId: copyCallId },
            actor: { type: 'agent', id: 'builtin:assistant' },
            itemId: `native-call:${f.run.id}:${copyCallId}`,
            payload: {
              kind: 'tool',
              runId: f.run.id,
              callId: copyCallId,
              tool: 'agent.result',
              sourceInputSeq: 1
            },
            occurredAt: new Date()
          }
        ]);
      const session = (await f.sessions.store.getSession(scope, sessionId))!;
      const beforeInputSeq = session.nextInputSeq;
      const snapshot = await context.buildSnapshot(scope, sessionId, {
        position: { audience: 'members', historyFromInputSeq: 1 },
        beforeInputSeq
      });
      expect(snapshot.sections.some((entry) => entry.text.includes('data.addText'))).toBe(true);
      if (copyCallId)
        expect(
          sessionToolEvidence(snapshot.sections).some((entry) => entry.callId === copyCallId)
        ).toBe(true);
      // Test only the accepted-summary persistence/auth boundary. No model adapter or model invocation.
      await context.compactAutomatically(scope, sessionId, {
        throughSeq: await f.sessions.store.eventHead(scope, sessionId),
        summaryText: 'Historical Data summary: Original historical attachment bytes.',
        actor: { type: 'human', id: f.owner.userId },
        now: new Date(),
        sourceDigest: snapshot.digest,
        beforeInputSeq,
        modelId: newEntityId()
      });
      if (automaticSummary === 'twice') {
        const again = await context.buildSnapshot(scope, sessionId, {
          position: { audience: 'members', historyFromInputSeq: 1 },
          beforeInputSeq
        });
        expect(sessionToolEvidence(again.sections)).toHaveLength(0);
        await context.compactAutomatically(scope, sessionId, {
          throughSeq: await f.sessions.store.eventHead(scope, sessionId),
          summaryText: 'Historical Data summary: Original historical attachment bytes.',
          actor: { type: 'human', id: f.owner.userId },
          now: new Date(),
          sourceDigest: again.digest,
          beforeInputSeq,
          modelId: newEntityId()
        });
      }
      const compacted = await context.buildSnapshot(scope, sessionId);
      expect(compacted.sections.some((entry) => entry.role === 'summary')).toBe(true);
      sections = compacted.sections.map(({ role, inputId, text, summarySource }) => ({
        role,
        inputId,
        text,
        ...(summarySource ? { summarySource } : {})
      }));
      expect(
        sessionToolEvidence(sections),
        JSON.stringify({
          statistics: compacted.accounting,
          sections: compacted.sections.map((entry) => ({
            role: entry.role,
            seq: entry.seq,
            source: entry.sourceItemId
          }))
        })
      ).toHaveLength(0);
    }
    const accessRun = await f.nextRun(sections);
    expect(accessRun.binding!.closureDigest).not.toBe(f.run.binding!.closureDigest);
    const parent = (
      entry: typeof source,
      sourceScope: NonNullable<Parameters<SessionEvidenceOptions['authorizeSources']>[4]>
    ): ApplicationDependencyParent => ({
      capability: f.capability,
      arguments: f.args,
      origin: { kind: 'historical', evidence, source: entry, sourceScope }
    });
    const readerFor = (authorizeSources: SessionEvidenceOptions['authorizeSources']) =>
      new SessionEvidenceReader({ store: f.sessions.store, messages, authorizeSources });
    const otherOwner = newEntityId();
    const setOriginalAttachmentOwned = async (owned: boolean) => {
      const facts = dataSourceEvidenceSchema.parse(value.dataSourceEvidence);
      const attachment = facts.sources[0]?.source.resource;
      if (
        facts.sources.length !== 1 ||
        attachment?.kind !== 'keeco' ||
        attachment.owner !== 'artifact'
      )
        throw new Error('Expected one original Data attachment');
      // Core Files checks the artifact's owner independently of the Data installation.
      const { rows } = await f.db.query(
        `UPDATE artifacts SET created_by=?
         WHERE id=? AND tenant_id=? AND created_by=? RETURNING id`,
        [
          owned ? f.owner.userId : otherOwner,
          attachment.entityId,
          f.owner.tenantId,
          owned ? otherOwner : f.owner.userId
        ]
      );
      expect(rows).toEqual([{ id: attachment.entityId }]);
    };
    return {
      ...f,
      source,
      accessRun,
      evidence,
      messages,
      readerFor,
      setOriginalAttachmentOwned,
      parent,
      copyCallId,
      copyValue
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}

export async function maintenanceFixture(
  resolver: NonNullable<ApplicationDependencyResolver['maintenance']> = async () => ({
    dependencies: [
      { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
    ],
    sourceDigest: 'original-dynamic',
    withRead: async (task) => task()
  }),
  declare = true
) {
  const f = await historicalFixture(undefined, declare, 'dynamic', undefined, false, resolver);
  await f.rootPermission('data', [f.capability], true);
  const request = {
    purpose: 'session-compaction' as const,
    principal: f.run.input.principal!,
    sessionId: f.run.sessionId!,
    audience: 'members' as const,
    snapshotDigest: 'original',
    sections: f.accessRun.input.sessionContext!.sections
  };
  const validate = (
    consume: (
      request: import('@keeco/execution-plane').SessionMaintenanceSourceRequest,
      parent: import('@keeco/execution-plane').ApplicationMaintenanceDependencyParent
    ) => Promise<void>
  ) =>
    new SessionEvidenceReader({
      store: f.sessions.store,
      messages: f.messages,
      authorizeSources: async () => [],
      authorizeMaintenanceSources: async (current, entries, _signal, sourceScope) => {
        await consume(current, {
          capability: f.capability,
          arguments: f.args,
          evidence: f.evidence,
          source: entries[0]!,
          sourceScope: sourceScope!
        });
        return [true];
      }
    }).validateMaintenance(request);
  return { ...f, request, validate };
}

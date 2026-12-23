import { hostPluginBinding, hostPluginScope } from './helpers/host-plugin.js';
import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import { applicationDeclarationOf } from '../packages/execution-plane/dist/application-permission-port.js';
import { newEntityId } from '@keeco/ids';
import { openWarmPersonalLocal } from './helpers/warm-personal-local.js';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { SqliteRunStore, buildExecutionBinding } from '@keeco/agent-runtime';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  SqliteApplicationInvocation,
  createRunPrincipalReader
} from '@keeco/execution-plane';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';
import { installFeishuTestSource } from './helpers/installed-feishu.js';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { permissionControl } from './helpers/permission-policy.js';

it('persists a builtin application declaration only for the original live preparation and actual installed scope', async () => {
  // A cold data root spends ~49s installing shipped plugins; reuse a warmed copy
  // so the budget covers the declaration logic instead of one-time assembly.
  const warm = await openWarmPersonalLocal('agenda-declarations');
  const host = warm.host;
  try {
    const owner = (await host.owners.current())!;
    const db = host.runtime.context.sqliteDatabase;
    const feishu = await installFeishuTestSource(host, 'isolated_declarations', {
      grantedScopes: [
        'calendar:calendar:read',
        'calendar:calendar.event:read',
        'calendar:calendar.event:update',
        'calendar:calendar.event:delete'
      ]
    });
    const sendRead = feishu.send.getMockImplementation()!;
    const writes = () => feishu.send.mock.calls.filter(([request]) => request.method !== 'GET');
    const store = await SqliteRunStore.open(db);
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
    const capability = 'agenda.events.read';
    const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 180_000 };
    // This dispatch protocol fixture controls reads explicitly. Keep periodic calendar
    // synchronization outside its window; concurrent observation rejection has its own tests.
    const schedule = globalThis.setInterval;
    const interval = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation((callback, delay, ...args) =>
        schedule(callback, delay === 60_000 ? 3_600_000 : delay, ...args)
      );
    const component = await hostPluginBinding(host, 'agenda').finally(() => interval.mockRestore());
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      skills: [],
      budget,
      tools: [
        capability,
        'agenda.events.create',
        'agenda.events.update',
        'agenda.events.delete'
      ].map((capability) => ({
        capability,
        capabilityVersion: '1.0.0',
        plugin: null,
        component,
        operations: [],
        applicationSources: capability === 'agenda.events.create' ? [] : [feishu.pin]
      })),
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const runId = newEntityId();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: 'personal',
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: [capability, 'agenda.events.create', 'agenda.events.update', 'agenda.events.delete'],
      budget,
      binding,
      principal,
      history: null,
      executionKind: 'harness',
      approvalMode: 'full_access',
      now: new Date()
    });
    // This protocol test drives dispatch directly, without Harness's heartbeat.
    // Keep its real writer lease long enough for several guarded source calls.
    const ledger = localRunLedger(db, { leaseMs: 180_000 }),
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
    const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
    const run = (await store.getRun(runId))!;
    const reference = {
      kind: 'native-tool-preparation' as const,
      runId,
      runtimeSessionId,
      writerFence: ownership.writerFence,
      callId: 'tool:agenda-read',
      generation: run.leaseGeneration,
      bindingDigest: binding.closureDigest
    };
    const apps = host.runtime.context.pluginResources;
    const actor = { kind: 'local-owner' as const, id: owner.ownerId };
    const scope = hostPluginScope(host, 'agenda', (capability) =>
      ['agenda.events.update', 'agenda.events.delete'].includes(capability)
        ? '已授权的外部日历'
        : '本机个人日程'
    );
    const definition = host.runtime.harness.capabilityCatalog
      .list()
      .find((item) => item.id === capability)!;
    expect(definition.registered).toBe(true);
    let liveScopeReads = 0;
    const declarations = await SqliteApplicationPermissionDeclarations.open(
      db,
      store,
      async (_run, capability) => {
        liveScopeReads++;
        return scope.current(owner.ownerId, capability);
      },
      { ownerId: owner.ownerId, itemId: component.installationId, domain: 'agenda' }
    );
    declarations.bindInstallationPredicates(scope.predicates);
    const args = { from: '2026-12-01T00:00:00+08:00', until: '2026-12-02T00:00:00+08:00' };
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, store),
      () => host.runtime.harness.capabilityCatalog.list()
    );
    permissions.attachApplications(declarations);
    const offer = (await permissions.offer(run, capability, args))!;
    expect(offer).toBeTruthy();
    expect(await permissions.allowsTaskDelegation(run, offer, args)).toBe(false);
    expect(liveScopeReads).toBe(0);
    await expect(
      declarations.declare({ ...reference, writerFence: 'wrong' }, run, definition, args, offer)
    ).rejects.toThrow();
    expect(await declarations.list(owner.ownerId, 'builtin:assistant')).toEqual([]);
    const bridgeReference = { ...reference, callId: 'tool:agenda-bridge' };
    const approve = createRunToolApprovalPolicyCore(
      store,
      { waiver: async () => null },
      permissions,
      undefined,
      permissionControl
    );
    expect(
      await approve({
        preparation: bridgeReference,
        runId,
        tenantId: owner.tenantId,
        callId: 'agenda-bridge',
        capabilityId: capability,
        toolName: capability,
        toolSchema: definition.schema,
        arguments: args,
        sideEffect: definition.sideEffect,
        signal: new AbortController().signal
      })
    ).toMatchObject({ kind: 'allow' });
    const basis = () =>
      db.query(
        'SELECT run_id,call_id,executor_key,basis FROM capability_authorization_records WHERE run_id=?',
        [runId]
      );
    // The installed provider authorizes this call without creating a task-wide grant.
    expect((await basis()).rows).toEqual([]);
    await permissions.recordDelegation(run, offer, 'agenda-bridge', args);
    await permissions.recordDelegation(run, offer, 'undeclared', args);
    await permissions.recordDelegation(run, offer, 'agenda-bridge', {
      ...args,
      until: '2026-12-03T00:00:00+08:00'
    });
    expect((await basis()).rows).toEqual([]);
    const display = applicationDeclarationOf(bridgeReference);
    expect(display).toMatchObject({ capability, destination: '本机个人日程' });
    const saved = await declarations.declare(reference, run, definition, args, offer);
    expect(
      (await declarations.list(owner.ownerId, 'builtin:assistant')).some(
        (row) => row.id === display?.id
      )
    ).toBe(true);
    expect((await declarations.declare(reference, run, definition, args, offer)).id).toBe(saved.id);
    const readsBeforeMatch = liveScopeReads;
    expect(await declarations.matches(run, capability, args, offer, reference.callId)).toBe(true);
    expect(liveScopeReads).toBeGreaterThan(readsBeforeMatch);
    const readsBeforeOtherArgs = liveScopeReads;
    expect(
      await declarations.matches(
        run,
        capability,
        { ...args, until: '2026-12-03T00:00:00+08:00' },
        offer,
        reference.callId
      )
    ).toBe(false);
    expect(liveScopeReads).toBe(readsBeforeOtherArgs);
    await expect(
      declarations.declare(
        reference,
        run,
        definition,
        { ...args, until: '2026-12-03T00:00:00+08:00' },
        offer
      )
    ).rejects.toThrow();
    expect(await permissions.allowsTaskDelegation(run, offer, args)).toBe(true);
    const native = { ...reference, kind: 'native-tool' as const, attemptId: newEntityId() };
    expect(
      await ledger.beginDispatch({
        ownership,
        callId: native.callId,
        attemptId: native.attemptId,
        providerOrTool: capability,
        kind: 'tool',
        intent: {
          executionPin: { capability },
          arguments: args,
          sideEffect: definition.sideEffect,
          schemaDigest:
            'sha256:' + createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
        }
      })
    ).toMatchObject({ state: 'new' });
    const invocation = new SqliteApplicationInvocation(
      db,
      store,
      permissions,
      createRunPrincipalReader({
        store,
        hostAuthority: 'device',
        proofActive: async (principal) => {
          const actual = await host.owners.current();
          return (
            principal.localOwnerAuthentication?.ownerId === actual?.ownerId &&
            principal.localOwnerAuthentication?.deviceId === actual?.deviceId
          );
        }
      }),
      async (accepted, action) => {
        expect(
          accepted.tools.find((tool) => tool.capability === capability)?.applicationSources
        ).toEqual([feishu.pin]);
        const source = await apps.feishuHost!.resolve(
          actor,
          feishu.pin.installationId,
          feishu.pin.revisionId
        );
        return apps.installations.withUseCommitGuard!(
          source.installation,
          source.scope,
          action,
          source.revision.id
        );
      }
    );
    await expect(
      invocation.invocation(run, capability, args, { ...native, writerFence: 'wrong' })
    ).rejects.toThrow();
    await expect(
      invocation.invocation(
        run,
        capability,
        { ...args, until: '2026-12-04T00:00:00+08:00' },
        native
      )
    ).rejects.toThrow();
    const access = await invocation.invocation(run, capability, args, native);
    expect(
      (
        await host.runtime.context.meetingAgenda
          .forInvocation(access.invocation)
          .snapshot(access.ownerId)
      ).events
    ).toEqual([]);
    expect(feishu.send.mock.calls.some(([request]) => request.url.includes('/events'))).toBe(false);
    const remote = await host.runtime.context.meetingAgenda
      .forInvocation(access.invocation)
      .snapshot(access.ownerId, args);
    expect(remote.events).toEqual(
      expect.arrayContaining([expect.objectContaining({ title: 'Native source event' })])
    );
    expect(feishu.send.mock.calls.some(([request]) => request.method === 'GET')).toBe(true);
    expect(writes()).toHaveLength(0);
    const egress = await db.query(
      'SELECT payload FROM connection_egress_audit WHERE connection_id=?',
      [feishu.connection.connectionId]
    );
    expect(egress.rows.length).toBeGreaterThan(0);
    for (const row of egress.rows)
      expect(JSON.parse(String(row.payload))).toMatchObject({ runId, callId: native.callId });
    const observedEvent = remote.events.find((event) => event.title === 'Native source event')!;
    // The host prepares with its owner's own access; the task's call then carries the result.
    const agendaHost = host.runtime.context.meetingAgenda.forInvocation({
      kind: 'background',
      principal: {
        ...proof.facts.localOwnerAuthentication,
        scope: { tenantId: owner.tenantId, userId: owner.userId }
      }
    });
    const { change: updateArgs, observed } = await agendaHost.prepareEvent(
      owner.ownerId,
      {
        sourceId: observedEvent.sourceId,
        eventId: observedEvent.id,
        expectedRevisionAt: observedEvent.revisionAt,
        changes: { title: 'Updated native source event' }
      },
      true
    );
    expect(updateArgs.prepared).toMatchObject({
      external: true,
      title: 'Native source event',
      participants: ['Ada']
    });
    expect(writes()).toHaveLength(0);
    const prepareWrite = async (
      capability: string,
      args: Record<string, unknown>,
      call: string
    ) => {
      const definition = host.runtime.harness.capabilityCatalog
        .list()
        .find((entry) => entry.id === capability)!;
      const offer = (await permissions.offer(run, capability, args))!;
      expect(offer).toBeTruthy();
      const preparation = { ...reference, callId: `tool:${call}` };
      await declarations.declare(preparation, run, definition, args, offer);
      const dispatch = { ...preparation, kind: 'native-tool' as const, attemptId: newEntityId() };
      expect(
        await ledger.beginDispatch({
          ownership,
          callId: dispatch.callId,
          attemptId: dispatch.attemptId,
          providerOrTool: capability,
          kind: 'tool',
          intent: {
            executionPin: { capability },
            arguments: args,
            sideEffect: definition.sideEffect,
            schemaDigest:
              'sha256:' +
              createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
          }
        })
      ).toMatchObject({ state: 'new' });
      return invocation.invocation(run, capability, args, dispatch);
    };
    const update = await prepareWrite('agenda.events.update', updateArgs, 'update-external');
    const updateBody = {
      kind: 'update',
      commandKey: `${run.id}:update-external`,
      expectedRevisionAt: updateArgs.expectedRevisionAt,
      changes: updateArgs.changes
    };
    await expect(
      host.runtime.context.meetingAgenda
        .forInvocation(update.invocation)
        .mutateEvent(
          owner.ownerId,
          observedEvent.sourceId,
          observedEvent.id,
          { ...updateBody, changes: { title: 'not the approved input' } },
          { prepared: updateArgs.prepared }
        )
    ).rejects.toThrow();
    expect(feishu.send.mock.calls.some(([request]) => request.method === 'GET')).toBe(true);
    expect(writes()).toHaveLength(0);
    feishu.send.mockImplementation(async (request) => {
      if (request.method === 'GET') return sendRead(request);
      expect(request.method).toBe('PATCH');
      expect(request.url).toContain('/calendars/native-calendar/events/native-external-event');
      expect(await request.json()).toMatchObject({
        summary: 'Updated native source event',
        need_notification: false
      });
      return Response.json({
        code: 0,
        data: {
          event: { event_id: 'native-external-event', summary: 'Updated native source event' }
        }
      });
    });
    const updated = await host.runtime.context.meetingAgenda
      .forInvocation(update.invocation)
      .mutateEvent(owner.ownerId, observedEvent.sourceId, observedEvent.id, updateBody, {
        prepared: updateArgs.prepared
      });
    expect(updated).toMatchObject({
      receipt: { runId, callId: 'tool:update-external', outcome: 'updated' },
      synchronization: 'required'
    });
    expect(writes()).toHaveLength(1);
    // A successful response does not forge a synchronized cache observation.
    expect(
      (
        await host.runtime.context.meetingAgenda
          .forInvocation(access.invocation)
          .snapshot(owner.ownerId)
      ).events.find((event) => event.id === observedEvent.id)?.title
    ).toBe('Native source event');
    const stale = await agendaHost.readBackEvent(owner.ownerId, observed, updateArgs.changes);
    expect(stale.observed.event.title).toBe('Native source event');
    const deletionObservation = (
      await host.runtime.context.meetingAgenda
        .forInvocation(access.invocation)
        .snapshot(owner.ownerId)
    ).events.find((event) => event.id === observedEvent.id)!;
    const deletionArgs = {
      sourceId: observedEvent.sourceId,
      eventId: observedEvent.id,
      expectedRevisionAt: deletionObservation.revisionAt
    };
    const deletion = await prepareWrite('agenda.events.delete', deletionArgs, 'delete-external');
    feishu.send.mockImplementation(async (request) => {
      if (request.method === 'GET') return sendRead(request);
      expect(request.method).toBe('DELETE');
      throw new Error('protocol fixture: response lost after send');
    });
    await expect(
      host.runtime.context.meetingAgenda
        .forInvocation(deletion.invocation)
        .mutateEvent(owner.ownerId, observedEvent.sourceId, observedEvent.id, {
          kind: 'delete',
          commandKey: `${run.id}:delete-external`,
          expectedRevisionAt: deletionObservation.revisionAt
        })
    ).rejects.toMatchObject({ code: 'agenda_write_unconfirmed' });
    expect(writes()).toHaveLength(2);
    feishu.restore();
    const createCapability = 'agenda.events.create';
    const createArgs = {
      title: '真实派发日程',
      startsAt: '2026-12-01T10:00:00+08:00',
      endsAt: '2026-12-01T11:00:00+08:00'
    };
    const prepareCreate = async (call: string) => {
      const definition = host.runtime.harness.capabilityCatalog
        .list()
        .find((item) => item.id === createCapability)!;
      const offer = (await permissions.offer(run, createCapability, createArgs))!;
      const preparation = { ...reference, callId: `tool:${call}` };
      await declarations.declare(preparation, run, definition, createArgs, offer);
      const dispatch = { ...preparation, kind: 'native-tool' as const, attemptId: newEntityId() };
      expect(
        await ledger.beginDispatch({
          ownership,
          callId: dispatch.callId,
          attemptId: dispatch.attemptId,
          providerOrTool: createCapability,
          kind: 'tool',
          intent: {
            executionPin: { capability: createCapability },
            arguments: createArgs,
            sideEffect: definition.sideEffect,
            schemaDigest:
              'sha256:' +
              createHash('sha256').update(JSON.stringify(definition.schema)).digest('hex')
          }
        })
      ).toMatchObject({ state: 'new' });
      return invocation.invocation(run, createCapability, createArgs, dispatch);
    };
    const firstCreate = await prepareCreate('create-agenda');
    const event = await host.runtime.context.meetingAgenda
      .forInvocation(firstCreate.invocation)
      .createPersonalEvent(owner.ownerId, 'native-create', createArgs);
    expect(event.title).toBe(createArgs.title);
    const lateCreate = await prepareCreate('late-create');
    let resume!: () => void;
    let paused = false;
    const wait = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const query = db.query.bind(db);
    const transaction = db.transaction.bind(db);
    const intercepted = vi.spyOn(db, 'transaction').mockImplementation(async (statements) => {
      if (statements.some(({ sql }) => sql.includes('INSERT INTO meeting_agenda_events'))) {
        paused = true;
        await wait;
      }
      return transaction(statements);
    });
    const pending = host.runtime.context.meetingAgenda
      .forInvocation(lateCreate.invocation)
      .createPersonalEvent(owner.ownerId, 'late-native-create', createArgs)
      .then(
        (value) => ({ value }),
        (error) => ({ error })
      );
    try {
      await expect.poll(() => paused, { timeout: 60_000, interval: 200 }).toBe(true);
      const actor = {
        tenantId: owner.tenantId,
        subjectId: owner.userId,
        subjectKind: 'user' as const
      };
      const stopping = host.pluginPlatform!.service.disable(
        actor,
        component.installationId,
        component.controlVersion
      );
      try {
        await expect
          .poll(
            async () =>
              (await host.pluginPlatform!.service.inspect(actor, component.installationId))
                .installation.desiredState
          )
          .toBe('disabled');
      } finally {
        resume();
        await stopping;
      }
      expect(await pending).toHaveProperty('error');
      expect((await query('SELECT id FROM meeting_agenda_events')).rows).toHaveLength(1);
    } finally {
      resume();
      await pending;
      intercepted.mockRestore();
    }
    expect(await declarations.matches(run, capability, args, offer, reference.callId)).toBe(false);
    expect(
      (await declarations.list(owner.ownerId, 'builtin:assistant')).find(
        (record) => record.id === saved.id
      )
    ).toMatchObject({ id: saved.id, destination: '本机个人日程', capability });
  } finally {
    await warm.cleanup();
  }
}, 200_000);

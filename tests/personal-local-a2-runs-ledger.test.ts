import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { sqliteEngine } from '@keeco/storage';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { SqlConnectionCoreStore } from '@keeco/connections';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { prepareToolInput, type DriverPatch } from '@keeco/agent-runtime';
import { personalLocalRegistrations } from '@keeco/plugins';
import type { DelegationOrderIdentity, DelegationOrderPayload } from '@keeco/session';
import { createHttpRequestProviderPlugin } from './helpers/http-request-connector.js';
import {
  startPersonalLocal,
  type LocalHostKeyChannel,
  type PersonalLocalRuntime
} from '../apps/api/src/local-entry.js';

/**
 * A2 composition 换装 (A04 request 9, rounds 5/10/11 — sources only, never
 * executed during development; A05 runs it at unified isolated verification).
 *
 * Pins the one-switch swap through the REAL entry: `admissionRuns: true`
 * mounts the agent-runtime ledger registration between the storage owner and
 * the sessions row (agent_runs exists before the real binding/admission ports
 * can be queried), self-composes the delegation target side over the real
 * execution seam, and answers honestly BEFORE first bootstrap — no local
 * actor means the run scope is unresolved and every order is durably rejected
 * `execution_unavailable`, never a fake accept. The A1 default (switch off)
 * keeps the honest no-ledger shape: no runs slice, no delegation surface.
 */

describe('A2 runs-ledger composition (admissionRuns)', () => {
  it('inserts the runs registration between the owner and the sessions row', () => {
    const registrations = personalLocalRegistrations('/tmp/keeco.sqlite3', {
      admissionRuns: true
    });
    expect(registrations.map((registration) => registration.name)).toEqual([
      '@keeco/storage-sqlite',
      '@keeco/plugin-platform/resources',
      '@keeco/personal-local-runs',
      '@keeco/personal-local-sessions'
    ]);
  });

  it('keeps the A1 default exactly as before — no runs row appears', () => {
    const registrations = personalLocalRegistrations('/tmp/keeco.sqlite3');
    expect(registrations.map((registration) => registration.name)).toEqual([
      '@keeco/storage-sqlite',
      '@keeco/plugin-platform/resources',
      '@keeco/personal-local-sessions'
    ]);
  });
});

describe('A2 runs-ledger boot (real entry)', () => {
  let directory: string;
  const runtimes: PersonalLocalRuntime[] = [];

  afterAll(async () => {
    for (const runtime of runtimes) await runtime.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-a2-runs-'));
    await writeFile(
      join(directory, 'local.yaml'),
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  cookieName: keeco_connection_host_isolated',
        '  localOrigin: http://127.0.0.1',
        'personal:',
        `  dataRoot: ${join(directory, 'data')}`,
        ''
      ].join('\n'),
      'utf8'
    );
  });

  /**
   * Host vault channel for the admissionRuns boot. The desktop host always
   * launches with one; its presence is what seals delegated runs `harness`
   * (pending until a driver acts) and composes the model-target slice this
   * vertical admits into. A bare host has neither.
   */
  const memoryVault = (): LocalHostKeyChannel => {
    const key = randomBytes(32);
    return {
      id: 'test-memory-vault',
      state: async () => 'available',
      current: async () => ({ keyId: 'test-key-1', key: new Uint8Array(key) }),
      historical: async () => null,
      close: async () => {}
    };
  };

  const boot = async (options: Parameters<typeof startPersonalLocal>[1] = {}) => {
    const config = await loadConfig(join(directory, 'local.yaml'));
    // SQLite is single-owner per dataRoot: every boot gets its own root (the
    // model-binding suite's pattern), so a second live host never collides
    // with the first one's storage registration.
    config.personal!.dataRoot = join(directory, `data-${runtimes.length}`);
    const runtime = await startPersonalLocal(config, { hostKey: memoryVault(), ...options });
    runtimes.push(runtime);
    return runtime;
  };

  /**
   * Seed the host's OWN catalog (provider → model → manual route) and a
   * credential sealed through the SAME vault the host booted with. The
   * submission resolver composes on every host with vault + catalog and
   * refuses an EMPTY catalog at accept (`model_unavailable`); this vertical
   * admits real delegated work, so the target's model surface must exist —
   * exactly the production desktop shape. No wire is dialed: nothing in this
   * suite dispatches a model call.
   */
  const seedCatalog = async (runtime: PersonalLocalRuntime, tenantId: string): Promise<void> => {
    const catalog = runtime.runtime.context.personalLocalModelCatalog.catalog;
    const box = await runtime.secrets!.box();
    const sealed = new ProviderCredentialResolver(box).seal('a2-runs-wire-key');
    const providerId = newEntityId();
    const modelId = newEntityId();
    const provider = await catalog.createProvider({
      id: providerId,
      tenantId,
      providerKey: 'a2-runs-openai',
      name: 'A2 Runs Provider',
      baseUrl: 'http://127.0.0.1:9',
      credentialRef: sealed,
      rpmLimit: null,
      tpmLimit: null,
      spendLimitMicros: null,
      status: 'active',
      ownerUserId: null
    });
    expect(provider.outcome).toBe('created');
    const model = await catalog.createModel({
      id: modelId,
      tenantId,
      providerId,
      ownerUserId: null,
      modelId: 'a2-runs-model-1',
      legacyModelIds: [],
      upstreamModelId: 'a2-runs-upstream-1',
      upstreamModelName: null,
      baseModelName: null,
      name: 'A2 Runs Model 1',
      modelVendor: null,
      modelTypes: ['chat'],
      modelFeatures: [],
      protocolCapabilities: null,
      webSearchEnabled: false,
      contextLength: null,
      maxOutputTokens: null,
      modelSource: null,
      pricing: null,
      status: 'enabled'
    });
    expect(model.outcome).toBe('created');
    const route = await catalog.createManualRoute({
      tenantId,
      modelCatalogId: modelId,
      providerId,
      upstreamModelId: 'a2-runs-upstream-1',
      priority: 100,
      weight: 100,
      complianceTags: [],
      protocolCapabilities: null,
      protocol: 'openai.chat',
      status: 'enabled'
    });
    expect(route.outcome).toBe('created');
  };

  const order = (overrides: Partial<DelegationOrderPayload> = {}): DelegationOrderPayload => ({
    taskPrompt: 'summarize the quarterly report',
    resultSchema: { type: 'object' },
    context: { taskPrompt: 'summarize the quarterly report', inputs: {} },
    authorityCeiling: null,
    hardDeadline: Date.now() + 60_000,
    budgetReference: 'resv-1',
    materials: null,
    materialsDigest: 'sha256:materials-1',
    sessionRef: 'sess_cloud_1',
    delegationRef: 'del_e1',
    ...overrides
  });
  const identity = (overrides: Partial<DelegationOrderIdentity> = {}): DelegationOrderIdentity => ({
    orderKey: 'delegation:del_e1',
    initiatorScope: 'cloud:tenant-9',
    initiatorSeq: 7,
    orderDigest: 'sha256:order-1',
    ...overrides
  });

  /** Drive one optimistic ledger step through the SAME store the host exposed. */
  const drive = async (runtime: PersonalLocalRuntime, runId: string, patch: DriverPatch) => {
    const run = await runtime.runs!.store.getRun(runId);
    if (!run) throw new Error(`run missing: ${runId}`);
    const next = await runtime.runs!.store.advanceDriver(
      runId,
      run.driverVersion,
      patch,
      new Date()
    );
    if (!next) throw new Error(`driver version conflict on ${runId}`);
    return next;
  };

  it('self-composes the delegation target over the real ledger, and stays honest pre-bootstrap', async () => {
    const runtime = await boot({ admissionRuns: true, hostKey: memoryVault() });
    expect(runtime.runs).toBeDefined();
    expect(runtime.delegationTarget).toBeDefined();
    // Drive admission and convergence directly so the recovery timer cannot win the same order.
    runtime.delegationTarget!.stopRecovery();

    // R16/R24 budget seam: this vertical runs the REAL composition, whose
    // admit verifies the sealed budgetReference BEFORE submit. The host's
    // ledger is therefore funded up front under the exact reference the
    // order carries — an unfunded reference is a durable `budget_unprepared`
    // reject by design, so this is the initiator-side precondition, never a
    // bypass (admission still re-reads the row by id and tenant).
    expect(
      await runtime.delegationTarget!.budget.reserve({
        id: 'resv-1',
        tenantId: 'tenant-no-actor-yet',
        bucket: 'delegation',
        limit: 10_000,
        amount: 100,
        windowMs: 3_600_000,
        requestId: 'delegation:del_e1'
      })
    ).toBe(true);

    // Without the device authority there is no recipient to attest a receipt.
    await expect(
      runtime.delegationTarget!.service.receiveOrder('tenant-no-actor-yet', identity(), order())
    ).rejects.toMatchObject({ code: 'peer_local_unavailable' });

    // First bootstrap resolves the scope; the SAME order shape is accepted
    // into the REAL ledger (a run row, pending until a driver acts).
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'a2-runs-test'
    });
    expect(runtime.runtime.context.get('peerConnections')).toBeUndefined();
    const configured = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/lan/configure',
      headers: {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: `keeco_connection_host_isolated=${bootstrap.token}`
      },
      payload: {
        label: 'Isolated delegation device',
        interfaceName: 'isolated-loopback',
        address: '127.0.0.1',
        port: 0,
        enabled: false
      }
    });
    expect(configured.statusCode, configured.body).toBe(200);
    expect(configured.json()).toMatchObject({
      device: { label: 'Isolated delegation device' },
      listener: 'off'
    });
    // The admitted order resolves its binding at accept: the host's own
    // catalog must name an executable model (provider + route + sealed
    // credential through the same vault), exactly like the desktop host.
    await seedCatalog(runtime, bootstrap.owner.tenantId);
    // A distinct funded reservation under the bootstrap tenant: reservation
    // ids are globally unique, so tenant one's row can never fund this order.
    expect(
      await runtime.delegationTarget!.budget.reserve({
        id: 'resv-boot',
        tenantId: bootstrap.owner.tenantId,
        bucket: 'delegation',
        limit: 10_000,
        amount: 100,
        windowMs: 3_600_000,
        requestId: 'delegation:del_e2'
      })
    ).toBe(true);
    const accepted = await runtime.delegationTarget!.service.receiveOrder(
      bootstrap.owner.tenantId,
      // A distinct order key: the pre-bootstrap attempt names
      // del_e1 under ITS tenant, and this vertical must not lean on any
      // cross-tenant same-key edge.
      identity({ orderKey: 'delegation:del_e2', initiatorSeq: 8 }),
      order({ budgetReference: 'resv-boot' })
    );
    expect(accepted.kind).toBe('created');
    if (accepted.kind !== 'created') throw new Error('unreachable');
    expect(accepted.receipt.state).toBe('accepted');
    const runId = accepted.receipt.runId!;
    const run = await runtime.runs!.store.getRun(runId);
    expect(run?.status).toBe('pending');
    expect(run?.binding?.principal.localOwnerAuthentication).toMatchObject({
      kind: 'local-owner',
      ownerId: bootstrap.owner.ownerId,
      deviceId: bootstrap.owner.deviceId
    });
    expect(run?.binding?.principal).not.toHaveProperty('accountAuthentication');

    // R01 through the composition: replaying the same identity answers the
    // SAME run — the order key is the ledger idempotency key.
    const replay = await runtime.delegationTarget!.service.receiveOrder(
      bootstrap.owner.tenantId,
      identity({ orderKey: 'delegation:del_e2', initiatorSeq: 8 }),
      order({ budgetReference: 'resv-boot' })
    );
    expect(replay).toMatchObject({ kind: 'receipt', receipt: { state: 'accepted', runId } });

    // The vertical settles through the real ledger: drive → converge →
    // completed receipt + parsed result inside the retention window.
    await drive(runtime, runId, { status: 'running' });
    const output = JSON.stringify({ summary: 'quarterly done', pages: 3 });
    await drive(runtime, runId, { status: 'succeeded', output });
    expect(await runtime.delegationTarget!.service.converge(bootstrap.owner.tenantId, 10)).toEqual([
      { orderKey: 'delegation:del_e2', outcome: 'settled' }
    ]);
    expect(
      await runtime.delegationTarget!.service.readReceipt(
        bootstrap.owner.tenantId,
        'delegation:del_e2'
      )
    ).toMatchObject({ state: 'completed' });
    expect(
      await runtime.delegationTarget!.service.readResult(
        bootstrap.owner.tenantId,
        'delegation:del_e2'
      )
    ).toEqual({ summary: 'quarterly done', pages: 3 });
  });

  it('publishes the real connections UI owner and serves its authenticated Session requests', async () => {
    const runtime = await boot({ admissionRuns: true });
    const config = await loadConfig(join(directory, 'local.yaml'));
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-connection-interactions'
    });
    const headers = {
      host: '127.0.0.1',
      cookie: `${config.identity.cookieName}=${bootstrap.token}`
    };
    const empty = await runtime.app.inject({
      url: `/api/v1/sessions/${newEntityId()}/connection-requests`,
      headers
    });
    expect(empty.statusCode, empty.body).toBe(200);
    const view = await runtime.app.inject({ url: '/api/v1/ui-plugins', headers });
    expect(view.statusCode, view.body).toBe(200);
    expect(view.json().bindings).toContainEqual(
      expect.objectContaining({
        pluginKey: 'keeco.connections',
        version: '0.1.0',
        active: true,
        generation: expect.any(String)
      })
    );
    const result = await runtime.app.inject({
      url: `/api/v1/sessions/${newEntityId()}/connection-requests`,
      headers
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({ interactions: [] });
  });

  it('pauses the actual host native tool before dispatch and dismisses it through the authenticated API', async () => {
    const runtime = await boot({ admissionRuns: true });
    expect(runtime.runtime.context.connections.registry.providerOf('http-request')).toBeNull();
    await runtime.runtime.context.plugin(createHttpRequestProviderPlugin());
    const config = await loadConfig(join(directory, 'local.yaml'));
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-native-wait'
    });
    const owner = bootstrap.owner;
    const headers = {
      host: '127.0.0.1',
      cookie: `${config.identity.cookieName}=${bootstrap.token}`
    };
    await seedCatalog(runtime, owner.tenantId);
    const facts = await (
      await openSqliteAuthorityCeilingSource(runtime.runtime.context.sqliteDatabase)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: owner.ownerId },
      workspaceId: config.runtime.workspaceId
    });
    if (!facts.ok || !facts.facts.localOwnerAuthentication) throw new Error('Missing host proof');
    const principal = {
      tenantId: owner.tenantId,
      workspaceId: config.runtime.workspaceId,
      subject: { kind: 'user' as const, id: owner.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: facts.facts.localOwnerAuthentication
    };
    const service = await runtime.runs!.agent();
    if (!service) throw new Error('Missing runtime service');
    const prepared = await service.prepareSessionExecution(
      {
        idempotencyKey: 'isolated-native-wait',
        prompt: 'Inspect tool connection preparation',
        tools: []
      },
      { principal, includeConnectionTools: true }
    );
    if (prepared.outcome !== 'resolved') throw new Error(prepared.reason);
    const runId = newEntityId();
    const submitted = await runtime.runs!.store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: owner.tenantId,
      workspaceId: config.runtime.workspaceId,
      authority: config.runtime.authority,
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: ['connector.http-request.get'],
      budget: prepared.binding.budget,
      binding: prepared.binding,
      principal,
      history: null,
      executionKind: 'harness',
      now: new Date()
    });
    const generation = runtime.runtime.harness.activeGeneration!;
    const selected = await runtime.bridge!.orchestrator.selectOrCreate({
      executionBinding: prepared.binding,
      executionGeneration: submitted.run.leaseGeneration,
      ownership: {
        runId,
        runtimeSessionId: newEntityId(),
        tenantId: owner.tenantId,
        workspaceId: config.runtime.workspaceId,
        conversationId: newEntityId(),
        publicationId: generation.publicationId,
        generationId: generation.id,
        createdAt: new Date().toISOString()
      },
      agentOptions: { provider: 'not-invoked', model: 'not-invoked' },
      resume: false
    });
    if (selected.path !== 'bridge') throw new Error(selected.reason);
    const abort = new AbortController();
    const tools = generation
      .internalContext()
      .get('tools') as import('@keeco/harness/runtime/tools').ToolRuntime;
    const pending = tools.execute({
      callId: 'isolated-connection-wait' as never,
      name: 'connector.http-request.get',
      arguments: { url: 'https://fixture.invalid/never-sent' },
      agent: selected.run.agent,
      signal: abort.signal
    });
    let finished: unknown;
    void pending.then((result) => {
      finished = result;
    });
    try {
      await vi.waitFor(async () =>
        expect(
          await runtime.runs!.store.listConnectionRequests(runId),
          JSON.stringify(finished)
        ).toHaveLength(1)
      );
      const listing = await runtime.app.inject({
        url: `/api/v1/runs/${runId}/connection-requests`,
        headers
      });
      expect(listing.statusCode, listing.body).toBe(200);
      const request = listing.json().interactions[0];
      expect(request).toMatchObject({ runId, status: 'pending', ready: false });
      expect(
        (
          await runtime.runtime.context.sqliteDatabase.query(
            'SELECT call_id FROM agent_call_correlations WHERE run_id=?',
            [runId]
          )
        ).rows
      ).toEqual([]);
      const response = await runtime.app.inject({
        method: 'POST',
        url: `/api/v1/genui/runs/${runId}/connection-requests/${request.id}`,
        headers,
        payload: {
          requestDigest: request.requestDigest,
          expectedRevision: request.revision,
          response: { kind: 'dismissed' }
        }
      });
      expect(response.statusCode, response.body).toBe(200);
      expect((await pending).isError).toBe(true);
      expect((await runtime.runs!.store.listConnectionRequests(runId))[0]?.status).toBe(
        'dismissed'
      );
      const refused = (
        await runtime.runtime.context.sqliteDatabase.query(
          'SELECT intent,receipt FROM agent_call_correlations WHERE run_id=?',
          [runId]
        )
      ).rows;
      expect(refused).toHaveLength(1);
      expect(JSON.parse(String(refused[0]!.intent))).toMatchObject({ notDispatched: true });
      expect(JSON.parse(String(refused[0]!.receipt))).toMatchObject({ outcome: 'cancelled' });
    } finally {
      abort.abort();
      await pending;
    }
  });

  it.each(['absent', 'credentials-missing'] as const)(
    'seals and dispatches native connector operations through the actual owner host (%s)',
    async (connectionState) => {
      const runtime = await boot({ admissionRuns: true });
      await runtime.runtime.context.plugin(createHttpRequestProviderPlugin());
      const owner = await runtime.owners.current();
      if (!owner) throw new Error('Expected real device owner');
      await seedCatalog(runtime, owner.tenantId);
      const workspaceId = (await loadConfig(join(directory, 'local.yaml'))).runtime.workspaceId;
      const source = await openSqliteAuthorityCeilingSource(runtime.runtime.context.sqliteDatabase);
      const facts = await source.ceiling({
        subject: { kind: 'local-owner', ownerId: owner.ownerId },
        workspaceId
      });
      if (!facts.ok || !facts.facts.localOwnerAuthentication)
        throw new Error('Missing owner proof');
      const agent = await runtime.runs?.agent();
      if (!agent) throw new Error('Missing actual run service');
      const connectionId = newEntityId();
      if (connectionState === 'credentials-missing') {
        // Isolated storage fixture: a connection whose secret is unavailable
        // must pass the actual owner/run authorization, then require reauth.
        const core = new SqlConnectionCoreStore(
          sqliteEngine(runtime.runtime.context.sqliteDatabase)
        );
        await core.insertConnection({
          connectionId,
          tenantId: owner.tenantId,
          userId: owner.userId,
          providerId: 'http-request',
          providerAppId: null,
          externalAccountId: null,
          authMethod: 'secret-input',
          grantedScopes: ['http.request'],
          enabledOperations: [],
          status: 'active',
          credentialRevision: 1,
          expiresAt: null
        });
      }
      const result = await agent.prepareSessionExecution(
        {
          idempotencyKey: 'isolated-connector-inventory',
          prompt: 'Inspect host capability admission',
          tools: []
        },
        {
          principal: {
            tenantId: owner.tenantId,
            workspaceId,
            subject: { kind: 'user', id: owner.userId },
            source: 'trusted-local',
            delegatedBy: null,
            localOwnerAuthentication: facts.facts.localOwnerAuthentication
          },
          includeConnectionTools: true
        }
      );
      expect(result.outcome).toBe('resolved');
      if (result.outcome !== 'resolved') throw new Error(result.reason);
      expect(result.binding.principal.localOwnerAuthentication).toEqual(
        facts.facts.localOwnerAuthentication
      );
      expect(result.binding.tools).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            capability: 'connector.http-request.get',
            connector: expect.objectContaining({ unbound: true })
          })
        ])
      );
      // Exercise the production dispatcher without starting a model driver. The
      // isolated catalog above supplies admission metadata only; no model wire.
      const run = await agent.openAuthoringToolSession({
        id: newEntityId(),
        taskId: newEntityId(),
        ownerSessionId: newEntityId(),
        binding: result.binding,
        prompt: 'Verify native connector dispatch'
      });
      const capability = result.binding.tools.find(
        (tool) => tool.capability === 'connector.http-request.get'
      )!;
      const created = await runtime.runs!.store.createCall({
        runId: run.id,
        callId: newEntityId(),
        kind: 'tool',
        capabilityId: capability.capability,
        capabilityVersion: capability.capabilityVersion,
        input: prepareToolInput(
          {
            toolCallId: 'isolated-http-read',
            name: capability.capability,
            arguments: JSON.stringify({ url: 'https://example.invalid/' })
          },
          0
        ).input,
        idempotencyKey: newEntityId(),
        sideEffect: 'none',
        deadlineAt: new Date(Date.now() + 30_000),
        now: new Date()
      });
      expect(created.outcome).toBe('created');
      if (created.outcome !== 'created') throw new Error('Missing connector call');
      await agent.dispatchAll(1);
      let call = (await runtime.runs!.store.listCalls(run.id)).find(
        (call) => call.id === created.call.id
      )!;
      if (call.approval?.status === 'pending') {
        expect(
          (
            await runtime.runs!.store.decideApproval({
              runId: run.id,
              callId: call.id,
              requestDigest: call.approval.requestDigest,
              decision: 'approved',
              principal: result.binding.principal,
              now: new Date()
            })
          ).outcome
        ).toBe('decided');
        await agent.dispatchAll(1);
        call = (await runtime.runs!.store.listCalls(run.id)).find(
          (call) => call.id === created.call.id
        )!;
      }
      expect(call).toMatchObject({
        status: 'failed',
        error: {
          code: connectionState === 'absent' ? 'connection_required' : 'connection_reauth'
        }
      });
      const pin = await runtime.runs!.store.getRunConnection(run.id, 'http-request');
      if (connectionState === 'absent') expect(pin).toBeNull();
      else {
        expect(pin).toEqual({ kind: 'local', connectionId });
        const audits = (
          await runtime.runtime.context.sqliteDatabase.query(
            'SELECT effect,principal_kind,principal_id,payload FROM authorization_decisions WHERE resource_id=?',
            [connectionId]
          )
        ).rows;
        expect(audits.length).toBeGreaterThan(0);
        for (const audit of audits) {
          expect(audit).toMatchObject({
            effect: 'allow',
            principal_kind: 'agent-run',
            principal_id: run.id
          });
          expect(JSON.parse(String(audit.payload))).toMatchObject({
            initiatorKind: 'local-owner',
            initiatorId: owner.ownerId,
            callId: call.id
          });
        }
      }
    }
  );

  it('keeps the A1 default delegation-less and ledger-less', async () => {
    const runtime = await boot();
    expect(runtime.runs).toBeUndefined();
    expect(runtime.delegationTarget).toBeUndefined();
  });
});

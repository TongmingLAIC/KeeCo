import { randomBytes } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { openSqliteAuthorityCeilingSource } from '@keeco/identity';
import { hostPluginBinding, setHostPluginEnabled } from './helpers/host-plugin.js';
import type { InjectOptions } from 'fastify';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { MaterialTransfer } from '@keeco/artifacts';
import {
  SessionItemProjection,
  SessionRunProjection,
  type RemoteDelegationExecutionPort
} from '@keeco/session';
import {
  cordisHost,
  personalLocalBundle,
  personalLocalProfile,
  personalLocalRegistrations
} from '@keeco/plugins';
import {
  startPersonalLocal,
  type LocalHostKeyChannel,
  type PersonalLocalRuntime
} from '../apps/api/src/local-entry.js';

/** Current Cordis declarations, reverse disposal and real isolated local-owner boot.
 * The injected delegation execution seam tests protocol/ledger composition only;
 * no model or agent execution is simulated or claimed verified here. */

describe('personal-local composition', () => {
  it('declares the local applications, identity authorities and service profile', () => {
    expect(personalLocalProfile.map((entry) => entry.id)).toEqual([
      'keeco-permission-control',
      'keeco-monitor-panel',
      'keeco-creation',
      'keeco-creator-registry',
      'keeco-skill-creator',
      'keeco-agent-creator',
      'keeco-optimization-registry',
      'keeco-skill-optimizer',
      'keeco-agent-optimizer',
      'keeco-skills',
      'keeco-websearch',
      'keeco-knowledge',
      'keeco-tags',
      'keeco-system-calendar',
      'keeco-system-macos-computer',
      'keeco-system-macos-files',
      'keeco-system-macos-notifications',
      'keeco-system-macos-search',
      'keeco-system-macos-share',
      'keeco-system-macos-system-audio',
      'keeco-system-macos-terminal',
      'keeco-system-windows-computer',
      'keeco-system-windows-files',
      'keeco-system-windows-notifications',
      'keeco-system-windows-search',
      'keeco-system-windows-share',
      'keeco-system-windows-system-audio',
      'keeco-system-windows-terminal',
      'keeco-system-linux-files',
      'keeco-system-linux-share',
      'keeco-data-chat',
      'keeco-personal-contacts',
      'keeco-automation',
      'keeco-automation-skills',
      'keeco-whiteboard',
      'keeco-coding',
      'KeeCoMem',
      'keeco-speech',
      'keeco-meeting',
      'keeco-model-routing',
      'keeco-meeting-agenda',
      'keeco-personal-todos',
      'keeco-notifications',
      'keeco-connector-tencent-meeting',
      'keeco-credentials',
      'keeco-connections',
      'keeco-starmap',
      'keeco-host-network',
      'keeco-device-discovery',
      'keeco-connector-github',
      'keeco-connector-gitee',
      'personal-local-storage',
      'keeco-plugin-resources',
      'keeco-feishu-calendar-containers',
      'keeco-sessions',
      'keeco-projects',
      'personal-local-sessions',
      'personal-local-model-catalog',
      'keeco-identity-local-owner-principal',
      'keeco-identity-authorization',
      'keeco-connector-run-authority',
      'keeco-connections-egress',
      'keeco-connections-host-facts',
      'keeco-connections-tools',
      'keeco-connections-auth-device-code',
      'keeco-connections-auth-oauth-pkce',
      'keeco-connections-auth-secret-input',
      'keeco-connections-auth-mcp',
      'keeco-connections-auth-cli',
      'keeco-connectors-github',
      'keeco-linkee-community',
      'keeco-connectors-gitee',
      'keeco-knowledge-subscription',
      'keeco-appweave',
      'keeco-klein',
      'keeco-feishu'
    ]);
    expect(personalLocalProfile.find((entry) => entry.id === 'keeco-starmap')).toMatchObject({
      disabled: true
    });
    expect(personalLocalBundle.id).toBe('@keeco/personal-local');
    expect(personalLocalBundle.version).toBe('0.1.0');
    expect(personalLocalBundle.peers).toEqual(cordisHost);
  });

  it('mounts the owner first so reverse disposal closes the database last', () => {
    const registrations = personalLocalRegistrations('/tmp/keeco.sqlite3');
    // The store and sessions borrow the same storage owner; both dispose before it.
    expect(registrations.map((registration) => registration.name)).toEqual([
      '@keeco/storage-sqlite',
      '@keeco/plugin-platform/resources',
      '@keeco/personal-local-sessions'
    ]);
    const withCatalog = personalLocalRegistrations('/tmp/keeco.sqlite3', { modelCatalog: true });
    expect(withCatalog.map((registration) => registration.name)).toEqual([
      '@keeco/storage-sqlite',
      '@keeco/plugin-platform/resources',
      '@keeco/personal-local-sessions',
      '@keeco/personal-local-model-catalog'
    ]);
  });
});

describe('personal-local boot composition (real entry)', () => {
  let directory: string;
  const runtimes: PersonalLocalRuntime[] = [];
  const hostKeyMaterial = randomBytes(32);

  afterAll(async () => {
    for (const runtime of runtimes) await runtime.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  const boot = async (
    options: Parameters<typeof startPersonalLocal>[1] = {}
  ): Promise<{
    runtime: PersonalLocalRuntime;
    tenantId: string;
    cookie: () => NonNullable<InjectOptions['headers']>;
    bindings: () => Promise<unknown[]>;
  }> => {
    while (runtimes.length) await runtimes.pop()!.close();
    const config = await loadConfig(join(directory, 'local.yaml'));
    const runtime = await startPersonalLocal(config, {
      userTerminalHome: join(directory, 'terminal'),
      hostKey: {
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-composition', key: hostKeyMaterial }),
        historical: async () => null,
        close: async () => {}
      },
      ...options
    });
    runtimes.push(runtime);
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'composition-test'
    });
    const cookie = () => ({
      host: '127.0.0.1',
      cookie: `${config.identity.cookieName}=${bootstrap.token}`
    });
    const bindings = async () => {
      const ui = await runtime.app.inject({ url: '/api/v1/ui-plugins', headers: cookie() });
      expect(ui.statusCode, ui.body).toBe(200);
      return ui.json().bindings;
    };
    return { runtime, tenantId: bootstrap.owner.tenantId, cookie, bindings };
  };

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-composition-'));
    await writeFile(
      join(directory, 'local.yaml'),
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  cookieName: keeco_composition_isolated',
        '  localOrigin: http://127.0.0.1',
        'artifacts:',
        `  directory: ${join(directory, 'attachments')}`,
        'personal:',
        `  dataRoot: ${join(directory, 'data')}`,
        ''
      ].join('\n'),
      'utf8'
    );
  });

  it('exposes the active Monitor panel and its private performance snapshot on the desktop', async () => {
    const { runtime, cookie, bindings } = await boot({ admissionRuns: true });
    const url = '/api/v1/agent-activity/monitor';
    const app = runtime.app;
    const anonymous = await app.inject({ url, headers: { host: '127.0.0.1' } });
    expect(anonymous.statusCode).toBe(401);
    const activeMonitor = expect.objectContaining({ pluginKey: 'keeco.monitor', active: true });
    expect(await bindings()).not.toContainEqual(activeMonitor);
    const response = await app.inject({ url, headers: cookie() });
    expect(response.statusCode, response.body).toBe(200);
    expect(await bindings()).toContainEqual(activeMonitor);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.json()).toMatchObject({
      limit: 50,
      runs: [],
      summary: { running: 0, completed: 0, p95Ms: null, modelCalls: 0 }
    });
    const forged = await app.inject({ url: url + '?tenantId=another', headers: cookie() });
    expect(forged.statusCode).toBe(400);

    const { tenantId, userId, ownerId } = (await runtime.owners.current())!;
    const { sqliteDatabase, personalLocalSessions } = runtime.runtime.context;
    const workspaceId = 'default';
    const proof = await (
      await openSqliteAuthorityCeilingSource(sqliteDatabase)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId },
      workspaceId
    });
    if (!proof.ok || !proof.facts.localOwnerAuthentication) throw new Error('missing owner');
    const now = new Date();
    const { admission } = personalLocalSessions;
    const { submissionToken } = await admission.createDraft(tenantId, userId, 60_000, now);
    const item = await admission.accept({
      tenantId,
      workspaceId,
      actor: { type: 'human', id: userId },
      submissionToken,
      payloadDigest: submissionToken,
      kind: 'queue',
      content: { text: 'Monitor' },
      now
    });
    if (item.outcome !== 'accepted') throw new Error(item.outcome);
    const { sessionId, inputId, inputSeq } = item;
    const runId = newEntityId();
    await runtime.runs!.store.submitRun({
      tenantId,
      workspaceId,
      runId,
      taskId: newEntityId(),
      authority: 'local',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      now,
      prompt: 'fixture-private-prompt',
      tools: [],
      binding: null,
      history: null,
      budget: { maxCalls: 1, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
      principal: {
        tenantId,
        workspaceId,
        subject: { kind: 'user', id: userId },
        source: 'trusted-local',
        delegatedBy: null,
        localOwnerAuthentication: proof.facts.localOwnerAuthentication
      },
      sessionAdmission: { sessionId, inputId, stopEpoch: 0, role: 'root' },
      sessionContext: {
        sessionId,
        sourceInputSeq: inputSeq,
        answeringInputSeq: inputSeq,
        policyRevision: 0,
        digest: runId,
        sections: []
      }
    });
    const snapshot = () => app.inject({ url, headers: cookie() });
    const active = await snapshot();
    expect(active.json().runs).toMatchObject([{ runId, sessionId }]);
    expect(active.body).not.toContain('fixture-private-prompt');
    const detail = (id = runId, suffix = '') =>
      app.inject({ url: url + '/' + id + '/timeline' + suffix, headers: cookie() });
    const initial = await detail();
    expect(initial.statusCode, initial.body).toBe(200);
    expect(initial.body).not.toContain('fixture-private-prompt');
    expect(initial.json().steps).toContainEqual(expect.objectContaining({ runId, phase: 'run' }));
    expect((await detail(newEntityId())).statusCode).toBe(404);
    expect((await detail(runId, '?cursor=bad')).statusCode).toBe(400);
    expect((await detail(runId, '?tenantId=other')).statusCode).toBe(400);
    runtime.runtime.monitor.timing({
      runId: newEntityId(),
      phase: 'queue',
      startedAt: now.getTime(),
      elapsedMs: 1
    });
    runtime.runtime.monitor.timing({
      runId,
      phase: 'context',
      strategyVersion: 'native-complete-v2',
      startedAt: now.getTime(),
      elapsedMs: 27
    });
    await expect
      .poll(async () => (await detail()).json().steps)
      .toContainEqual(
        expect.objectContaining({
          runId,
          phase: 'context',
          name: 'native-complete-v2',
          elapsedMs: 27
        })
      );
    expect((await snapshot()).json().runs[0].version).toBe('native-complete-v2');
    const { installationId } = await hostPluginBinding(runtime, 'monitor');
    await setHostPluginEnabled(runtime, installationId, false);
    expect((await snapshot()).statusCode).toBe(503);
    expect((await detail()).statusCode).toBe(503);
    await setHostPluginEnabled(runtime, installationId, true);
    expect((await snapshot()).json().runs).toMatchObject([{ runId, sessionId }]);
  });

  it('keeps management products off the local host', async () => {
    const { runtime, cookie } = await boot();
    const url = '/api/v1/auth/management-session';
    const headers = { ...cookie(), origin: 'http://127.0.0.1' };
    const status = await runtime.app.inject({ url, headers });
    expect(status.json()).toMatchObject({
      scopes: [],
      consolePlugins: [],
      consoleInstallations: []
    });
    const platform = await runtime.app.inject({
      url,
      headers,
      method: 'POST',
      payload: { tenantId: '' }
    });
    expect(platform.statusCode).toBe(403);
  });

  it('composes MaterialTransfer from the three real owners and stays delegation-less by default', async () => {
    const { runtime, cookie, bindings } = await boot();
    expect(runtime.materials).toBeInstanceOf(MaterialTransfer);
    expect(runtime.delegationTarget).toBeUndefined();

    expect(await bindings()).not.toContainEqual(
      expect.objectContaining({ pluginKey: 'keeco.starmap', active: true })
    );

    const discovery = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/discovery/interfaces',
      headers: { ...cookie(), origin: 'http://127.0.0.1' }
    });
    expect(discovery.statusCode).toBe(200);
    expect(Array.isArray(discovery.json().addresses)).toBe(true);
    expect(await bindings()).toContainEqual(
      expect.objectContaining({
        pluginKey: 'keeco.starmap',
        active: true,
        generation: expect.any(String)
      })
    );

    const unknownInterface = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/discovery/scan',
      headers: { ...cookie(), origin: 'http://127.0.0.1' },
      payload: { interfaceName: 'keeco-isolated-missing-interface', address: '192.0.2.10' }
    });
    expect(unknownInterface.statusCode).toBe(503);
    expect(unknownInterface.json().error.code).toBe('discovery_interface_unavailable');

    const anonymous = await runtime.app.inject({
      headers: { host: '127.0.0.1' },
      method: 'POST',
      url: '/api/v1/delegation-orders',
      payload: { protocolVersion: 1, tenantId: 't', identity: {}, payload: {} }
    });
    expect(anonymous.statusCode).toBe(401);

    // Authenticated but NOT mounted: the honest absence is a 404, not a fake
    // accept-and-reject surface.
    const absent = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: await cookie(),
      payload: { protocolVersion: 1, tenantId: 't', identity: {}, payload: {} }
    });
    expect(absent.statusCode).toBe(404);
  });

  it('mounts the delegation target side only when the host injects a real execution port', async () => {
    const runId = newEntityId();
    const protocolExecution: RemoteDelegationExecutionPort = {
      submit: async () => ({ outcome: 'submitted', runId }),
      cancel: async () => ({ outcome: 'requested' }) as const,
      inspect: async () => null,
      loadResult: async () => null
    };
    const { runtime, tenantId, cookie } = await boot({
      delegationTarget: { execution: protocolExecution, retentionMs: 60_000 }
    });
    expect(runtime.delegationTarget).toBeDefined();

    // Full path through the real inbox + facade: authenticated by the real
    // local session and tenant. The execution seam is a protocol fixture only;
    // this assertion does not verify a real agent or model run.
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: cookie(),
      payload: {
        protocolVersion: 1,
        tenantId,
        identity: {
          orderKey: 'composition-order-1',
          initiatorScope: 'edge:device-test',
          initiatorSeq: 1,
          orderDigest: 'digest-composition-1'
        },
        payload: {
          taskPrompt: 'Composition boot check',
          resultSchema: null,
          context: null,
          authorityCeiling: null,
          hardDeadline: Date.now() + 60_000,
          budgetReference: null,
          materialsDigest: null,
          sessionRef: 'ses-boot',
          delegationRef: 'dlg-boot'
        }
      }
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.kind).toBe('created');
    expect(body.receipt.state).toBe('accepted');
    expect(body.receipt.runId).toBe(runId);

    // A version the entry does not list fails visibly even on the mounted
    // face — with a fully valid order behind it (the gate runs after parse,
    // before any admission).
    const future = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: cookie(),
      payload: {
        protocolVersion: 7,
        tenantId,
        identity: {
          orderKey: 'composition-order-future',
          initiatorScope: 'edge:device-test',
          initiatorSeq: 2,
          orderDigest: 'digest-composition-future'
        },
        payload: {
          taskPrompt: 'Future version probe',
          resultSchema: null,
          context: null,
          authorityCeiling: null,
          hardDeadline: Date.now() + 60_000,
          budgetReference: null,
          materialsDigest: null,
          sessionRef: 'ses-boot',
          delegationRef: 'dlg-boot'
        }
      }
    });
    expect(future.statusCode).toBe(400);
    expect(future.json().error.code).toBe('delegation_version_unsupported');

    // 03b device-credential path over the REAL identity owner: a credential
    // this host has never paired is a typed deny (403 + reason) — never a
    // session fallback, never a silent pass. No cookie is presented.
    const deviceDenied = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/delegation-orders',
      headers: { host: '127.0.0.1', authorization: 'Bearer not-a-paired-device-key' },
      payload: {
        protocolVersion: 1,
        tenantId,
        identity: {
          orderKey: 'composition-order-device',
          initiatorScope: 'edge:device-test',
          initiatorSeq: 3,
          orderDigest: 'digest-composition-device'
        },
        payload: {
          taskPrompt: 'Unpaired device probe',
          resultSchema: null,
          context: null,
          authorityCeiling: null,
          hardDeadline: Date.now() + 60_000,
          budgetReference: null,
          materialsDigest: null,
          sessionRef: 'ses-boot',
          delegationRef: 'dlg-boot'
        }
      }
    });
    expect(deviceDenied.statusCode).toBe(403);
    const deniedBody = deviceDenied.json();
    expect(deniedBody.error.code).toBe('delegation_principal_denied');
    expect(deniedBody.error.reason).toBe('unknown_credential');
  });

  it('provides the search service and both read tools to the desktop run host', async () => {
    const { runtime } = await boot({ admissionRuns: true });
    expect(runtime.runtime.context.get('websearch')?.service).toBeDefined();
    for (const id of ['web.search', 'web.fetch'])
      expect(runtime.runtime.harness.capabilityCatalog.list(id)).toContainEqual(
        expect.objectContaining({ id, registered: true, sideEffect: 'none' })
      );
  });

  it('forks a recorded task reply through the personal-local Session routes', async () => {
    const { runtime, tenantId, cookie } = await boot({ admissionRuns: true });
    const { userId } = (await runtime.owners.current())!;
    const { store, admission } = runtime.runtime.context.personalLocalSessions;
    const runs = runtime.runs!.store;
    const scope = { tenantId };
    const workspaceId = 'default';
    const sessionId = newEntityId();
    const now = new Date();
    const prompt = '汇总本期工程进展';
    const output = '本期工程进展已汇总。';
    await store.createSession({
      ...scope,
      workspaceId,
      sessionId,
      ownerType: 'human',
      ownerId: userId,
      title: '工程周报',
      now
    });
    const runId = newEntityId();
    const { run } = await runs.submitRun({
      ...scope,
      workspaceId,
      runId,
      taskId: newEntityId(),
      authority: 'local',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt,
      tools: [],
      budget: { maxCalls: 1, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
      binding: null,
      principal: null,
      history: null,
      now
    });
    const running = await runs.advanceDriver(run.id, run.driverVersion, { status: 'running' }, now);
    if (!running) throw new Error('Fixture run was not started');
    expect(
      await runs.advanceDriver(run.id, running.driverVersion, { status: 'succeeded', output }, now)
    ).toMatchObject({ status: 'succeeded' });

    const input = await admission.accept({
      ...scope,
      workspaceId,
      sessionId,
      actor: {
        type: 'service',
        id: 'execution-entry',
        authorityCeiling: { onBehalfOf: { userId, source: 'automation' } }
      },
      submissionToken: 'isolated-scheduled-input',
      payloadDigest: 'isolated-scheduled-input',
      kind: 'advance',
      content: { text: prompt },
      now
    });
    if (input.outcome !== 'accepted') throw new Error(input.outcome);
    const { inputId, inputSeq } = input;
    expect(
      await admission.markInputEvidence(
        scope,
        sessionId,
        inputId,
        'runtime_received',
        { claim: { claimedByRun: runId } },
        now
      )
    ).toBe(true);
    await new SessionRunProjection({ store, admission }).projectRunSettlement(
      scope,
      sessionId,
      {
        runId,
        runRole: 'root',
        status: 'succeeded',
        output,
        sourceInputSeq: inputSeq,
        answeringInputSeq: inputSeq
      },
      now
    );
    await new SessionItemProjection({ store }).advance(scope, sessionId);
    const throughSeq = await store.eventHead(scope, sessionId);

    const headers = { ...cookie(), origin: 'http://127.0.0.1' };
    const draft = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/session-drafts',
      headers
    });
    expect(draft.statusCode, draft.body).toBe(201);
    const fork = () =>
      runtime.app.inject({
        method: 'POST',
        url: `/api/v1/sessions/${sessionId}/fork`,
        headers,
        payload: {
          creationToken: draft.json().submissionToken,
          fromTurn: { inputSeq, placement: 'after' }
        }
      });
    const created = await fork();
    expect(created.statusCode, created.body).toBe(201);
    const { forkSessionId } = created.json();
    expect(forkSessionId).toBe(draft.json().draftId);
    expect(created.json().throughSeq).toBe(throughSeq);

    const origin = await runtime.app.inject({
      url: `/api/v1/sessions/${forkSessionId}/fork-origin`,
      headers
    });
    expect(origin.statusCode, origin.body).toBe(200);
    expect(origin.json()).toMatchObject({
      sourceSessionId: sessionId,
      throughSeq,
      messages: [
        { role: 'input', text: prompt },
        { role: 'agent', text: output }
      ]
    });
    const replay = await fork();
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toMatchObject({ outcome: 'replay', forkSessionId });
  });
});

describe('personal-local host vault channel', () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-hostkey-'));
    await writeFile(
      join(directory, 'local.yaml'),
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  cookieName: keeco_composition_isolated',
        '  localOrigin: http://127.0.0.1',
        'artifacts:',
        `  directory: ${join(directory, 'attachments')}`,
        'personal:',
        `  dataRoot: ${join(directory, 'data')}`,
        ''
      ].join('\n'),
      'utf8'
    );
  });

  afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  /** Structural fake of the desktop vault channel (class privates must not leak). */
  const fakeVault = (keyId: string): { channel: LocalHostKeyChannel; closed: () => boolean } => {
    let closed = false;
    const key = randomBytes(32);
    const channel: LocalHostKeyChannel = {
      state: async () => 'available',
      current: async () => ({ keyId, key }),
      historical: async () => null,
      close: async () => {
        closed = true;
      }
    };
    return { channel, closed: () => closed };
  };

  it('refuses a bare boot without the host key required for local-owner identity', async () => {
    const config = await loadConfig(join(directory, 'local.yaml'));
    await expect(startPersonalLocal(config)).rejects.toThrow('local_owner_host_key_required');
  });

  it('resolves the key ring through SecretsAccess and reports the domain available', async () => {
    const vault = fakeVault('k-composition');
    const config = await loadConfig(join(directory, 'local.yaml'));
    const runtime = await startPersonalLocal(config, {
      hostKey: vault.channel,
      userTerminalHome: join(directory, 'terminal')
    });
    try {
      expect(runtime.hostKey).toBe(vault.channel);
      expect(runtime.secrets).toBeDefined();
      // The boot probe already resolved once; box() returns the SAME cached
      // SecretsBox and it actually seals/opens — the capability claim is
      // backed by working crypto, not by a flag.
      const box = await runtime.secrets!.box();
      const sealed = box.encrypt('composition-host-key-check');
      expect(box.decrypt(sealed)).toBe('composition-host-key-check');
      const status = await runtime.app.inject({
        method: 'GET',
        url: '/api/v1/system/local-runtime',
        headers: { host: '127.0.0.1' }
      });
      const secrets = status
        .json()
        .capabilities.find((row: { domain: string }) => row.domain === 'secrets');
      expect(secrets).toEqual({ domain: 'secrets', state: 'available' });
    } finally {
      await runtime.close();
      // Channel closes LAST, after the composition — and exactly once.
      expect(vault.closed()).toBe(true);
    }
  });

  it('refuses to boot when the configured vault cannot serve a key', async () => {
    const broken: LocalHostKeyChannel = {
      state: async () => 'unsupported',
      current: async () => {
        throw new Error('unreachable in this state');
      },
      historical: async () => null,
      close: async () => undefined
    };
    const config = await loadConfig(join(directory, 'local.yaml'));
    // Fail-closed startup: a desktop host that names a vault but cannot serve
    // its key never gets a degraded backend with a dev-key fallback — the
    // typed SecretsError aborts boot before any composition exists.
    await expect(startPersonalLocal(config, { hostKey: broken })).rejects.toThrow(/unsupported/u);
  });
});

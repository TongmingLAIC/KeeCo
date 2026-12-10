import { parseDeviceAuthorization } from '@keeco/execution-plane';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { isolatedHostKey } from './helpers/isolated-host-key.js';
import { createServer } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { type CreateDelegationInput, pgSessionStore } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import {
  startPersonalLocal,
  createHostDelegationDirectory,
  type PersonalLocalRuntime
} from '../apps/api/src/local-entry.js';
import type { DelegationTargetDirectory } from '../apps/api/src/delegation-transport.js';

// A local host can present a device credential issued by a remote account authority.
// The target independently checks the credential, session anchor and model binding.
const PEER_SCOPE = 'device:peer-target-1';

type Enrollment = { baseUrl: string; tenantId: string; deviceKey: string };
type ProviderAnswer = { kind: 'ok'; deviceKey: string } | { kind: 'unavailable'; reason: string };

describe('trusted outbound delegation credentials (two real hosts)', () => {
  const runtimes: PersonalLocalRuntime[] = [];
  const directories: string[] = [];
  let cloud: Awaited<ReturnType<typeof cloudCredentialWorld>> | undefined;

  afterAll(async () => {
    for (const runtime of runtimes) await runtime.close().catch(() => undefined);
    await cloud?.close();
    for (const dir of directories) await rm(dir, { recursive: true, force: true });
  });

  const bootHost = async (options: Parameters<typeof startPersonalLocal>[1] = {}) => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-ocred-'));
    directories.push(dir);
    await writeFile(
      join(dir, 'local.yaml'),
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  localOrigin: http://127.0.0.1',
        '  cookieName: isolated_personal_local_outbound_credentials',
        'personal:',
        `  dataRoot: ${join(dir, 'data')}`,
        'artifacts:',
        `  directory: ${join(dir, 'attachments')}`,
        ''
      ].join('\n'),
      'utf8'
    );
    const config = await loadConfig(join(dir, 'local.yaml'));
    const socket = createServer();
    await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    config.server.port = port;
    config.identity.localOrigin = `http://127.0.0.1:${port}`;
    const runtime = await startPersonalLocal(config, { hostKey: isolatedHostKey(), ...options });
    runtimes.push(runtime);
    return runtime;
  };

  /** startPersonalLocal always binds a loopback listener — the real origin. */
  const originOf = (runtime: PersonalLocalRuntime): string => {
    const address = runtime.app.server.address();
    if (typeof address !== 'object' || address === null)
      throw new Error('personal-local host is not listening');
    return `http://127.0.0.1:${address.port}`;
  };

  const input = (delegationId: string): CreateDelegationInput => ({
    delegationId,
    parentRunId: 'run_ocred_parent',
    kind: 'task',
    taskPrompt: 'summarize the quarterly report',
    resultSchema: {
      type: 'object',
      required: ['summary'],
      properties: { summary: { type: 'string' } }
    },
    context: { taskPrompt: 'summarize the quarterly report', inputs: { doc: 'a.txt' } },
    recoveryCapability: null,
    depth: 1,
    resourceKeys: [],
    waitFor: [],
    createdByType: 'human',
    createdById: 'user-owner',
    authorityCeiling: null,
    now: new Date()
  });

  /**
   * The injected directory the initiator composes: resolves per dispatch
   * over the mutable enrollment record — the same live-per-call contract
   * the host-level enrollment store will satisfy.
   */
  const wiredDirectory = (
    enrollment: Enrollment,
    providerAnswer?: ProviderAnswer,
    scope = PEER_SCOPE
  ) =>
    ({
      resolve: async (targetScope: string) => {
        if (targetScope !== scope) return null;
        return {
          baseUrl: enrollment.baseUrl,
          tenantId: enrollment.tenantId,
          credential: {
            credential: async () =>
              providerAnswer ?? { kind: 'ok' as const, deviceKey: enrollment.deviceKey }
          }
        };
      }
    }) satisfies DelegationTargetDirectory;

  it('enrolls at a real target and delegates with the credential the judge accepts', async () => {
    cloud = await cloudCredentialWorld();
    const targetOrigin = await cloud.app.listen({ host: '127.0.0.1', port: 0 });
    const registered = await cloud.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'isolated-delegation@example.test',
        password: 'test-delegation-password-123'
      }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    const headers = {
      cookie: cloud.cookieOf(registered),
      origin: targetOrigin,
      host: new URL(targetOrigin).host
    };
    const me = await cloud.app.inject({ url: '/api/v1/me', headers });
    expect(me.statusCode, me.body).toBe(200);
    const targetTenantId = me.json().tenantId;
    const targetScope = `cloud:${targetTenantId}`;
    // Only admission is exercised: there is no model provider listening at this URL.
    const provider = await cloud.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=own',
      headers,
      payload: {
        providerKey: 'delegation-admission',
        name: 'Isolated admission',
        baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: randomBytes(24).toString('hex')
      }
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const model = await cloud.app.inject({
      method: 'POST',
      url: '/api/v1/models?scope=own',
      headers,
      payload: {
        providerId: provider.json().data.id,
        modelId: 'delegation-admission',
        upstreamModelId: 'delegation-admission',
        name: 'Isolated admission'
      }
    });
    expect(model.statusCode, model.body).toBe(201);
    const preference = await cloud.app.inject({
      method: 'POST',
      url: '/api/v1/models/preference/update',
      headers,
      payload: { modelScope: 'personal', defaultModelId: 'delegation-admission' }
    });
    expect(preference.statusCode, preference.body).toBe(200);
    const anchor = await pgSessionStore(cloud.pool).createSession({
      sessionId: newEntityId(),
      tenantId: targetTenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: me.json().id,
      title: 'Isolated remote delegation',
      now: new Date()
    });
    const issued = await cloud.app.inject({
      method: 'POST',
      url: '/api/v1/account/device-access',
      headers
    });
    expect(issued.statusCode, issued.body).toBe(200);
    const deviceKey = randomBytes(24).toString('hex');
    const consumeResponse = await fetch(
      `${targetOrigin}/api/v1/connectors/devices/pairing/consume`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: targetOrigin },
        body: JSON.stringify({
          code: parseDeviceAuthorization(issued.json().authorizationCode).code,
          deviceKey,
          metadata: { ip: '127.0.0.1', userAgent: 'outbound-credential-initiator' }
        })
      }
    );
    expect(consumeResponse.status).toBe(200);
    const consumed = (await consumeResponse.json()) as {
      accountId: string;
      deviceId: string;
      generation: number;
    };
    expect(consumed.accountId).toBe(registered.json().accountId);
    expect(typeof consumed.deviceId).toBe('string');
    expect(consumed.generation).toBeGreaterThan(0);

    // ---- Initiator host: the composed lane over the enrollment facts. The
    // observing fetchImpl delegates to the REAL fetch — it records, never
    // short-circuits; the judging side is untouched.
    const wire: Array<{
      url: string;
      authorization: string | null;
      status: number;
      body: unknown;
    }> = [];
    const observingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      const headers = init?.headers as Headers | undefined;
      wire.push({
        url: String(input),
        authorization: headers?.get?.('authorization') ?? null,
        status: response.status,
        body: await response
          .clone()
          .json()
          .catch(() => null)
      });
      return response;
    }) as typeof fetch;

    const initiator = await bootHost({
      admissionRuns: true,
      delegationInitiator: {
        directory: wiredDirectory(
          { baseUrl: targetOrigin, tenantId: targetTenantId, deviceKey },
          undefined,
          targetScope
        ),
        fetchImpl: observingFetch
      }
    });
    const initiatorBootstrap = await initiator.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'outbound-credential-initiator'
    });

    if (!initiator.delegationInitiator) throw new Error('Missing delegation initiator port');
    const resolved = await initiator.delegationInitiator();
    if (!resolved) throw new Error('initiator unresolved after bootstrap — lane test cannot run');
    const delegationId = newEntityId();
    const outcome = await resolved.initiator.delegate(
      { tenantId: initiatorBootstrap.owner.tenantId },
      anchor.id,
      { ...input(delegationId), createdById: initiatorBootstrap.owner.userId },
      targetScope,
      { hardDeadline: Date.now() + 120_000, budgetReference: null }
    );

    // Reconciliation can replay the order while the initiating request is in flight.
    const orderKey = `delegation:${delegationId}`;
    const first = wire[0]?.body as { receipt?: { runId?: string } } | undefined;
    const runId = first?.receipt?.runId;
    expect(runId).toEqual(expect.any(String));
    for (const delivery of wire) {
      expect(delivery).toMatchObject({
        url: `${targetOrigin}/api/v1/delegation-orders`,
        authorization: `Bearer ${deviceKey}`,
        status: 200,
        body: { receipt: { state: 'accepted', orderKey, runId } }
      });
    }
    expect(outcome).toMatchObject({ status: 'dispatched', orderKey });
  }, 90000);

  it('denies a wrong key typed at the real judge — the acceptance is gated, never open', async () => {
    const target = await bootHost({ admissionRuns: true });
    const targetOrigin = originOf(target);
    const targetBootstrap = await target.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'outbound-credential-target'
    });

    // Never enrolled anywhere: the target's judge must refuse it — and the
    // typed 403 must surface through the initiator lane, not be swallowed.
    const initiator = await bootHost({
      admissionRuns: true,
      delegationInitiator: {
        directory: wiredDirectory({
          baseUrl: targetOrigin,
          tenantId: targetBootstrap.owner.tenantId,
          deviceKey: 'never-enrolled-key-4f1c'
        })
      }
    });
    const initiatorBootstrap = await initiator.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'outbound-credential-initiator'
    });
    if (!initiator.delegationInitiator) throw new Error('Missing delegation initiator port');
    const resolved = await initiator.delegationInitiator();
    if (!resolved) throw new Error('initiator unresolved after bootstrap — lane test cannot run');
    await expect(
      resolved.initiator.delegate(
        { tenantId: initiatorBootstrap.owner.tenantId },
        'sess_ocred_2',
        input('del_ocred_2'),
        PEER_SCOPE,
        { hardDeadline: Date.now() + 120_000, budgetReference: null }
      )
    ).rejects.toMatchObject({
      status: 403,
      code: 'delegation_principal_denied'
    });
  }, 90000);

  it(
    'refuses an unusable enrollment locally, before any bytes leave',
    { timeout: 90000 },
    async () => {
      // Port 9 (discard) — nothing listens there. If the transport consulted
      // the network first, the outcome would be fetch-level 'unreachable'
      // (delegate answers pending_admission); the typed local refusal proves
      // the credential is asked BEFORE the wire.
      const initiator = await bootHost({
        admissionRuns: true,
        delegationInitiator: {
          directory: wiredDirectory(
            { baseUrl: 'http://127.0.0.1:9', tenantId: 'tenant-any', deviceKey: 'unused' },
            { kind: 'unavailable', reason: 'enrollment rotated out locally' }
          )
        }
      });
      const initiatorBootstrap = await initiator.owners.bootstrap({
        ip: '127.0.0.1',
        userAgent: 'outbound-credential-initiator'
      });
      if (!initiator.delegationInitiator) throw new Error('Missing delegation initiator port');
      const resolved = await initiator.delegationInitiator();
      if (!resolved) throw new Error('initiator unresolved after bootstrap — lane test cannot run');
      await expect(
        resolved.initiator.delegate(
          { tenantId: initiatorBootstrap.owner.tenantId },
          'sess_ocred_3',
          input('del_ocred_3'),
          PEER_SCOPE,
          { hardDeadline: Date.now() + 120_000, budgetReference: null }
        )
      ).rejects.toMatchObject({ code: 'delegation_credential_unavailable' });
    }
  );
});

describe('createHostDelegationDirectory credential mapping (unit)', () => {
  const endpoints = {
    endpointOf: async (deviceId: string) =>
      deviceId === 'dev-1'
        ? { baseUrl: 'http://peer-origin', learnedAt: 1, source: 'pairing' as const }
        : null
  };
  const resolveTenant = async () => 'tenant-a';

  it('attaches the source answer live per call on routed device endpoints', async () => {
    let answer: { kind: 'ok'; deviceKey: string } | { kind: 'unavailable'; reason: string } | null =
      { kind: 'ok', deviceKey: 'k-live' };
    const directory = createHostDelegationDirectory({
      endpoints,
      resolveTenant,
      credentials: { credentialFor: async () => answer }
    });
    const endpoint = await directory.resolve('device:dev-1');
    if (!endpoint?.credential) throw new Error('credential provider missing on routed endpoint');
    expect(endpoint.baseUrl).toBe('http://peer-origin');
    expect(endpoint.tenantId).toBe('tenant-a');
    expect(await endpoint.credential.credential()).toEqual({ kind: 'ok', deviceKey: 'k-live' });
    // LIVE per call: a rotation between calls is visible on the next ask.
    answer = { kind: 'ok', deviceKey: 'k-rotated' };
    expect(await endpoint.credential.credential()).toEqual({ kind: 'ok', deviceKey: 'k-rotated' });
    answer = { kind: 'unavailable', reason: 'revoked at target' };
    expect(await endpoint.credential.credential()).toEqual({
      kind: 'unavailable',
      reason: 'revoked at target'
    });
  });

  it('maps "no enrollment known" to the typed local refusal, never a keyless request', async () => {
    const directory = createHostDelegationDirectory({
      endpoints,
      resolveTenant,
      credentials: { credentialFor: async () => null }
    });
    const endpoint = await directory.resolve('device:dev-1');
    if (!endpoint?.credential) throw new Error('credential provider missing on routed endpoint');
    expect(await endpoint.credential.credential()).toEqual({
      kind: 'unavailable',
      reason: 'no outbound enrollment toward this target'
    });
  });

  it('keeps the credential-less composition when no source is composed', async () => {
    const directory = createHostDelegationDirectory({ endpoints, resolveTenant });
    const device = await directory.resolve('device:dev-1');
    expect(device?.credential).toBeUndefined();
    const cloud = await createHostDelegationDirectory({
      endpoints,
      resolveTenant,
      cloudOrigin: 'https://cloud.example'
    }).resolve('cloud:tenant-9');
    expect(cloud?.credential).toBeUndefined();
    expect(cloud?.baseUrl).toBe('https://cloud.example');
    expect(cloud?.tenantId).toBe('tenant-9');
  });

  it('carries the credential on cloud scopes too when a source knows them', async () => {
    const directory = createHostDelegationDirectory({
      endpoints,
      resolveTenant,
      cloudOrigin: 'https://cloud.example',
      credentials: {
        credentialFor: async (scope) =>
          scope === 'cloud:tenant-9' ? { kind: 'ok', deviceKey: 'cloud-key' } : null
      }
    });
    const cloud = await directory.resolve('cloud:tenant-9');
    if (!cloud?.credential) throw new Error('credential provider missing on cloud endpoint');
    expect(await cloud.credential.credential()).toEqual({ kind: 'ok', deviceKey: 'cloud-key' });
  });

  // ---- A04 ruling (b) on the executionScope vocabulary (interfaces §10
  // eighth batch addendum): outbound enrollment (tenant-matched) > config
  // cloudOrigin > null. The scope stays `cloud:<tenantId>` — enrollment
  // changes arrival and authentication, never the scope's identity.
  it('prefers a tenant-matched enrollment baseUrl over static config', async () => {
    const directory = createHostDelegationDirectory({
      endpoints,
      resolveTenant,
      cloudOrigin: 'https://cloud.example',
      enrollmentEndpoints: {
        endpointFor: async (scope) =>
          scope === 'cloud:tenant-9'
            ? { baseUrl: 'https://enrolled-cloud.example', tenantId: 'tenant-9' }
            : null
      }
    });
    const cloud = await directory.resolve('cloud:tenant-9');
    expect(cloud?.baseUrl).toBe('https://enrolled-cloud.example');
    expect(cloud?.tenantId).toBe('tenant-9');
  });

  it('falls to config when the enrollment tenant mismatches, never cross-tenant', async () => {
    const directory = createHostDelegationDirectory({
      endpoints,
      resolveTenant,
      cloudOrigin: 'https://cloud.example',
      enrollmentEndpoints: {
        // An enrollment held under ANOTHER tenant is not this scope's
        // enrollment — routing must not borrow it (cross-tenant endpoint or
        // credential), it falls to the configured origin.
        endpointFor: async () => ({ baseUrl: 'https://other.example', tenantId: 'tenant-other' })
      }
    });
    const cloud = await directory.resolve('cloud:tenant-9');
    expect(cloud?.baseUrl).toBe('https://cloud.example');
    expect(cloud?.tenantId).toBe('tenant-9');
  });

  it('stays unrouted when neither a tenant-matched enrollment nor config exists', async () => {
    const directory = createHostDelegationDirectory({
      endpoints,
      resolveTenant,
      enrollmentEndpoints: { endpointFor: async () => null }
    });
    expect(await directory.resolve('cloud:tenant-9')).toBeNull();
  });
});

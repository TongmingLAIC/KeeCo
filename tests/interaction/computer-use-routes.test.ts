import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import type { ProviderCapabilities } from '@keeco/interaction-contracts';
import type { SessionPrincipal } from '../../apps/api/src/session-auth.js';
import {
  registerInteractionComputerUseStatusRoute,
  type ComputerUseStatusPlugin
} from '../../apps/api/src/interaction-computer-use.js';
import { managementOperation } from '../../apps/api/src/management-credentials.js';

/**
 * Computer-use guidance face (2026-10-17 slice ①) — HTTP reachability and
 * the three honest layers of GET /api/v1/interactions/computer-use/status on
 * a bare Fastify with the exact per-request composition app.ts builds:
 *
 * Boundary conversions under test: the two-gate refusal envelopes (account
 * resolution, sandbox.read judged on the caller's user), the unconditional
 * registration contract (unconfigured answers 200 + configured:false, never
 * 404), the driver pin verdict projection, compose blockers only when the
 * family actually stayed absent, and the LIVE describe() probe — success and
 * honest failure (probeError, never a fake capability list).
 */

const TENANT = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8391';
const USER = '0192f6a1-71bd-7e4f-9c3a-1f2e3d4c5b6a';
const ACCOUNT = '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8392';

const DRIVER = {
  driverBinary: '/opt/keeco/cua-driver',
  driverVersion: '0.34.1',
  driverSha256: 'a'.repeat(64)
};

const capabilities: ProviderCapabilities = {
  protocolVersion: { major: 1, minor: 0 },
  providerId: 'cua',
  providerVersion: '0.34.1',
  surfaceKinds: ['native-window'],
  observationModes: ['ax', 'image'],
  actions: ['activate', 'set_text', 'select', 'scroll', 'key', 'pointer', 'drag'],
  executionModes: ['foreground'],
  backgroundActions: [],
  viewTransports: [],
  fileTransfer: { download: false, upload: false },
  inputModalities: ['mouse', 'keyboard'],
  platform: { os: 'macos', arch: 'arm64' },
  permissionStates: [
    { permission: 'accessibility', state: 'prompt' },
    { permission: 'screen_capture', state: 'unknown' }
  ],
  available: false,
  availabilityReason: 'cua-driver TCC gate: Accessibility=prompt'
};

interface ServerOptions {
  setting?: NonNullable<Parameters<typeof registerInteractionComputerUseStatusRoute>[1]['setting']>;
  principal?: { accountId?: string | undefined } | null;
  allow?: boolean;
  computerUse?: typeof DRIVER | null;
  driverFailure?: string | null;
  plugin?: ComputerUseStatusPlugin | null;
  composeBlockers?: string[];
  keecoAuthorization?: (
    accountId: string
  ) => Promise<'granted' | 'denied' | 'revoked' | 'unset' | 'unknown'>;
}

async function makeServer(options: ServerOptions = {}): Promise<{
  server: FastifyInstance;
  authorized: Array<{ id: string; tenantId: string }>;
}> {
  const authorized: Array<{ id: string; tenantId: string }> = [];
  const server = Fastify({ logger: false });
  server.decorateRequest('sessionPrincipal', null);
  const principal = 'principal' in options ? options.principal : { accountId: ACCOUNT };
  if (principal !== null)
    server.addHook('onRequest', async (request) => {
      request.sessionPrincipal = {
        user: { id: USER, tenantId: TENANT },
        accountId: (principal as { accountId?: string | undefined }).accountId
      } as SessionPrincipal;
    });
  registerInteractionComputerUseStatusRoute(server, {
    ...(options.setting ? { setting: options.setting } : {}),
    computerUse: options.computerUse ?? null,
    driverFailure: options.driverFailure ?? null,
    plugin: options.plugin ?? null,
    composeBlockers: options.composeBlockers ?? [],
    authorize: async (user) => {
      authorized.push(user);
      return options.allow !== false;
    },
    ...(options.keecoAuthorization ? { keecoAuthorization: options.keecoAuthorization } : {})
  });
  await server.ready();
  return { server, authorized };
}

describe('computer-use status route (slice ① guidance face)', () => {
  it('writes the account switch only with same-origin authority and the current revision', async () => {
    let current = { enabled: false, revision: 2 };
    const setting = {
      read: async () => current,
      set: async (accountId: string, enabled: boolean, revision: number) => {
        expect(accountId).toBe(ACCOUNT);
        if (revision !== current.revision) throw new Error('stale');
        return (current = { enabled, revision: revision + 1 });
      }
    };
    const { server } = await makeServer({ setting });
    try {
      const change = (origin: string) =>
        server.inject({
          method: 'POST',
          url: '/api/v1/interactions/computer-use/enabled',
          headers: { host: 'localhost', origin },
          payload: { enabled: true, revision: 2 }
        });
      expect((await change('http://foreign.test')).statusCode).toBe(403);
      expect((await change('http://localhost')).json()).toEqual({ enabled: true, revision: 3 });
      expect((await change('http://localhost')).statusCode).toBe(409);
      expect(
        (await server.inject('/api/v1/interactions/computer-use/status')).json().setting
      ).toEqual(current);
    } finally {
      await server.close();
    }
  });

  it('403 account_resolution_required without an authoritative account', async () => {
    const { server } = await makeServer({ principal: { accountId: undefined } });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/computer-use/status'
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('account_resolution_required');
    await server.close();
  });

  it('403 permission_required when the directory denies sandbox.read, judged on the caller user', async () => {
    const { server, authorized } = await makeServer({ allow: false });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/computer-use/status'
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('permission_required');
    expect(authorized).toEqual([{ id: USER, tenantId: TENANT }]);
    await server.close();
  });

  it('200 with the honest unconfigured answer (never 404), no probe dispatched', async () => {
    const { server } = await makeServer({ plugin: null });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/computer-use/status'
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      configured: false,
      driver: null,
      permissionHost: null,
      composed: false,
      capabilities: null,
      probedAt: null,
      probeError: null,
      gates: {
        driver: 'unconfigured',
        reachability: 'unknown',
        keecoAuthorization: 'unknown',
        osAuthorization: 'unknown'
      }
    });
    await server.close();
  });

  it('200 with the verified driver facts and the LIVE capability probe', async () => {
    const probedAt = Date.parse('2026-11-06T06:32:18Z');
    const describeSnapshot = vi.fn(async () => ({ at: probedAt, value: capabilities }));
    const { server } = await makeServer({
      computerUse: DRIVER,
      plugin: { describeSnapshot }
    });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/computer-use/status'
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.configured).toBe(true);
    expect(body.composed).toBe(true);
    expect(body.driver).toEqual({
      binaryPath: DRIVER.driverBinary,
      version: DRIVER.driverVersion,
      sha256: DRIVER.driverSha256,
      verified: true,
      failure: null
    });
    // LIVE probe passthrough: permissionStates drive the page's guidance.
    expect(body.capabilities.permissionStates).toEqual(capabilities.permissionStates);
    expect(body.capabilities.available).toBe(false);
    expect(body.capabilities.availabilityReason).toBe('cua-driver TCC gate: Accessibility=prompt');
    expect(body.probeError).toBeNull();
    expect(body.probedAt).toBe(new Date(probedAt).toISOString());
    expect(describeSnapshot).toHaveBeenCalledOnce();
    expect(body.gates).toEqual({
      driver: 'verified',
      reachability: 'reachable',
      keecoAuthorization: 'unknown',
      osAuthorization: 'pending'
    });
    await server.close();
  });

  it('keeps KeeCo denial, revocation and an unreachable device as separate facts', async () => {
    const describeSnapshot = vi.fn(async () => {
      throw new Error('driver transport failure');
    });
    const { server } = await makeServer({
      computerUse: DRIVER,
      plugin: { describeSnapshot },
      keecoAuthorization: async () => 'denied'
    });
    const denied = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/computer-use/status'
    });
    expect(denied.json().gates).toEqual({
      driver: 'verified',
      reachability: 'unreachable',
      keecoAuthorization: 'denied',
      osAuthorization: 'unknown'
    });
    expect(denied.json().capabilities).toBeNull();
    await server.close();

    const revoked = await makeServer({
      computerUse: DRIVER,
      plugin: { describeSnapshot: async () => ({ at: Date.now(), value: capabilities }) },
      keecoAuthorization: async () => 'revoked'
    });
    const response = await revoked.server.inject({
      method: 'GET',
      url: '/api/v1/interactions/computer-use/status'
    });
    expect(response.json().gates.keecoAuthorization).toBe('revoked');
    expect(response.json().gates.reachability).toBe('reachable');
    expect(response.json().gates.osAuthorization).toBe('pending');
    await revoked.server.close();
  });

  it('200 with the driver failure and compose blockers when the family stayed absent', async () => {
    const { server } = await makeServer({
      computerUse: DRIVER,
      driverFailure: 'digest_mismatch: expected aaaa, got bbbb',
      composeBlockers: ['驱动校验失败：digest_mismatch: expected aaaa, got bbbb']
    });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/computer-use/status'
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.driver).toMatchObject({
      verified: false,
      failure: 'digest_mismatch: expected aaaa, got bbbb'
    });
    expect(body.composed).toBe(false);
    expect(body.composeBlockers).toEqual([
      '驱动校验失败：digest_mismatch: expected aaaa, got bbbb'
    ]);
    expect(body.capabilities).toBeNull();
    await server.close();
  });

  it('200 with probeError (never a fake capability list) when describe() throws', async () => {
    const describeSnapshot = vi.fn(async () => {
      throw new Error('driver transport failure');
    });
    const { server } = await makeServer({
      computerUse: DRIVER,
      plugin: { describeSnapshot }
    });
    const response = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/computer-use/status'
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.capabilities).toBeNull();
    expect(body.probeError).toBe('driver transport failure');
    expect(body.probedAt).toBeNull();
    await server.close();
  });
});

it('binds local computer settings to the live desktop owner and hides the executable path', async () => {
  const app = Fastify();
  let owner: string | null = ACCOUNT;
  app.addHook('onRequest', async (request) => {
    request.localActor = { ownerId: ACCOUNT, userId: USER, tenantId: TENANT } as NonNullable<
      typeof request.localActor
    >;
  });
  const setting = {
    read: vi.fn(async () => ({ enabled: false, revision: 0 })),
    set: vi.fn(async () => ({ enabled: true, revision: 1 }))
  };
  registerInteractionComputerUseStatusRoute(app, {
    localDirectory: {
      kind: 'local-owner',
      subjectOfAuthentication: async () => null,
      subjectOfUser: async (id) => (id === USER ? owner : null),
      ownerContextOfSubject: async (id) =>
        id === ACCOUNT ? { userId: USER, tenantId: TENANT } : null
    },
    setting,
    computerUse: DRIVER,
    plugin: null,
    driverFailure: null,
    composeBlockers: []
  });
  try {
    const status = () => app.inject('/api/v1/interactions/computer-use/status');
    const enable = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/interactions/computer-use/enabled',
        headers: { host: 'localhost', origin: 'http://localhost' },
        payload: { enabled: true, revision: 0 }
      });
    expect((await status()).json().driver.binaryPath).toBe('KeeCo');
    expect((await enable()).statusCode).toBe(200);
    expect(setting.set).toHaveBeenCalledWith(ACCOUNT, true, 0);
    owner = null;
    expect((await status()).statusCode).toBe(403);
    expect((await enable()).statusCode).toBe(403);
    expect(setting.set).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

describe('management credential gate classification for the computer-use family', () => {
  it('keeps the session-facing reads (apps, status) out of the management gate', () => {
    expect(managementOperation('/api/v1/interactions/computer-use/apps')).toBe(false);
    expect(managementOperation('/api/v1/interactions/computer-use/status')).toBe(false);
  });
  it('still gates the enabled toggle, the family root and the ops family', () => {
    expect(managementOperation('/api/v1/interactions/computer-use/enabled')).toBe(true);
    expect(managementOperation('/api/v1/interactions/computer-use')).toBe(true);
    expect(managementOperation('/api/v1/interactions/computer-use/other')).toBe(true);
    expect(managementOperation('/api/v1/interactions/ops/status')).toBe(true);
    expect(managementOperation('/api/v1/interactions/enterprise-attach-endpoints')).toBe(true);
    expect(managementOperation('/api/v1/interactions/enterprise-devices')).toBe(true);
  });
});

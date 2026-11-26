import { mobileTestOwnerOptions } from './helpers/mobile-secrets.js';
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { newEntityId } from '@keeco/ids';

import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';
import {
  openMobileLocalIdentity,
  mobileLocalOwnerMetadata
} from '../apps/mobile/host/local-identity.js';
import {
  buildTrustedAccountConnectionEntries,
  openTrustedAccountConnections,
  type TrustedAadSecretsFacility,
  type TrustedAccountConnectionServices
} from '../apps/mobile/host/trusted-account-connection-entries.js';
import type { TrustedLocalOwnerView } from '../apps/mobile/host/trusted-entries.js';
import type { TrustedEntryHandler } from '../apps/mobile/host/trusted-engine-core.js';

/**
 * The EXTRACTED shared account-connection flow (phase 5d, 2026-10-23) on an
 * ISOLATED SQLite file with a SCRIPTED enterprise remote — supervisor §71:
 * the desktop personal-local test covers principals and credential rotation,
 * NOT this lane. Here the REAL owners run (SqliteDeviceTrustStore outbound
 * credentials + SqliteAccountConnections links + the shared
 * device-authorization core) behind the REAL trusted entries the mobile host
 * registers, with real serialization (the driver's `coordinate` mutex).
 *
 * The local principal is the REAL one, not a fabricated view: every world
 * opens the mobile identity authority (A02's SqliteAccountIdentityStore) on
 * the same driver and bootstraps it through `localDefault` — the account row
 * the connection owner's FOREIGN KEY (identity_account_connections →
 * identity_accounts) actually references, stable across a reopen because the
 * singleton marker hands back the SAME account. `resolveCurrent` resolves the
 * live session token through that same authority, exactly the wiring the
 * trusted host installs, so a connect can never name a local account the
 * identity owner never created.
 *
 * Proven here, per the review's explicit asks:
 * - the PENDING authorization state machine (start / status / cancel, and a
 *   new start canceling the previous handoff remotely first);
 * - the durable REVOCATION PROOF: a revoke the remote refuses leaves a
 *   sealed suspension proof, and a REOPENED host (new driver + new stores,
 *   same database file, same keystore) completes the revoke from that proof
 *   — the original device key, not a re-derived one;
 * - the unrecoverable-link window (a connecting row with no persisted proof
 *   is finished locally, no remote call invented);
 * - real binding semantics: the keystore stand-in BINDS every ref to its
 *   row's aad, so the AAD sealer path is exercised, not stubbed around.
 *
 * No PG, no network: the scripted remote answers every outbound call. One
 * temporary owner database per test, removed in `finally`.
 */

const ORIGIN = 'https://cloud.test';
// Compatibility fixture: a legacy external account reference exactly as
// migration 0079 persisted them (acct:…) — the shared schema still accepts
// these from the authenticated remote authority.
const ACCOUNT_ID = 'acct:cloud-owner-1';
const TENANT_ID = 'tenant_alpha1';
// Entity id minted by the owner's own generator (@keeco/ids), as AGENTS
// requires for Node-owned entity IDs — no hand-rolled UUID strategy.
const DEVICE_ID = newEntityId();

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Keystore stand-in with REAL binding semantics: every ref names its row's
 * aad, opening under a different aad fails, and the store SURVIVES a host
 * reopen — an AndroidKeyStore does too, which is exactly what makes the
 * durable-proof semantics observable here.
 */
class BindingAadSecrets implements TrustedAadSecretsFacility {
  private readonly rows = new Map<string, { aad: string; plaintext: string }>();
  private sequence = 0;
  private failNextSeal = false;

  armSealFailure(): void {
    this.failNextSeal = true;
  }

  sealAad(plaintext: string, aad: string): string {
    if (this.failNextSeal) {
      this.failNextSeal = false;
      throw new Error('keystore unavailable for sealing');
    }
    this.sequence += 1;
    const ref = `aad-ref:${this.sequence}`;
    this.rows.set(ref, { aad, plaintext });
    return ref;
  }

  openAad(ref: string, aad: string): string {
    const row = this.rows.get(ref);
    if (row === undefined) throw new Error('secret envelope corrupt');
    if (row.aad !== aad) throw new Error('secret envelope tag mismatch');
    return row.plaintext;
  }

  activeKeyId(): string {
    return 'aaaa1111bbbb2222';
  }

  sealedByActiveKey(ref: string, aad: string): boolean {
    const row = this.rows.get(ref);
    return row !== undefined && row.aad === aad;
  }
}

interface RemoteCall {
  pathname: string;
  body: Record<string, unknown>;
  bearer: string | null;
}

interface RemoteAnswer {
  status: number;
  json?: unknown;
}

/** The scripted enterprise: every outbound call answered in-process, logged. */
function scriptedRemote(handler: (call: RemoteCall) => RemoteAnswer): {
  fetch: typeof fetch;
  calls: RemoteCall[];
} {
  const calls: RemoteCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const body =
      init?.body !== undefined ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const bearer = headers['authorization']?.slice('Bearer '.length) ?? null;
    calls.push({ pathname: url.pathname, body, bearer });
    const answer = handler({ pathname: url.pathname, body, bearer });
    return new Response(answer.json === undefined ? '' : JSON.stringify(answer.json), {
      status: answer.status
    });
  };
  return { fetch: fetchImpl, calls };
}

const futureIso = (): string => new Date(Date.now() + 3_600_000).toISOString();

/** A `keeco-connect:` authorization code exactly as the Web page emits it. */
function connectCode(code: string): string {
  return `keeco-connect:${Buffer.from(
    JSON.stringify({ version: 1, origin: ORIGIN, code })
  ).toString('base64url')}`;
}

interface World {
  driver: MobileSqliteDriver;
  services: TrustedAccountConnectionServices;
  entries: Map<string, TrustedEntryHandler>;
  calls: RemoteCall[];
  close: () => Promise<void>;
}

async function openWorld(
  path: string,
  aad: BindingAadSecrets,
  script: (call: RemoteCall) => RemoteAnswer
): Promise<World> {
  const remote = scriptedRemote(script);
  const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
  const driver = MobileSqliteDriver.open(binding);
  // The REAL local identity authority on the same driver, first — the same
  // order the trusted host initializes (identity claims the owner, the
  // connection stores open after it). The local owner remains stable on reopen;
  // remote connections retain their own account identifiers.
  const identityCrypto = {
    sha256Hex,
    randomUrlSafeToken: () => randomBytes(32).toString('base64url')
  };
  const accounts = await openMobileLocalIdentity(driver, {
    sessionTtlMs: 3_600_000,
    rememberMeTtlMs: 3_600_000,
    crypto: identityCrypto,
    ...mobileTestOwnerOptions(path)
  });
  const login = await accounts.bootstrap(
    mobileLocalOwnerMetadata({ userAgent: 'keeco-shared-flow-test' })
  );
  const token = login.token;
  const services = await openTrustedAccountConnections(driver, aad, {
    deviceName: 'KeeCo 测试',
    userAgent: 'keeco-shared-flow-test',
    newDeviceKey: () => randomBytes(32).toString('base64url'),
    crypto: identityCrypto,
    fetchImpl: remote.fetch
  });
  // resolveCurrent resolves the REAL session through the REAL authority and
  // sanitizes the principal from the REAL persisted owner-user projection —
  // the same wiring the trusted host installs behind `owner.current`.
  const resolveCurrent = async (): Promise<TrustedLocalOwnerView | null> => {
    const principal = await accounts.resolve(token);
    if (principal === null) return null;
    const owner = principal.owner;
    return {
      ...(await accounts.view(owner)),
      scope: { tenantId: owner.tenantId, userId: owner.userId, status: 'active' }
    };
  };
  const entries = buildTrustedAccountConnectionEntries(driver, () => services, resolveCurrent);
  return {
    driver,
    services,
    entries,
    calls: remote.calls,
    close: async () => {
      await driver.close();
    }
  };
}

const invoke = async (world: World, name: string, payload: unknown): Promise<unknown> =>
  world.entries.get(name)!(payload);

/**
 * The remote's answers for one plain connected enterprise. The state object is
 * read LIVE so a test can flip the remote's posture mid-scenario.
 */
function enterpriseScript(state: {
  authorizationState: 'pending' | 'approved' | 'expired' | 'canceled';
  revokeStatus: number;
  identityStatus: number;
}): (call: RemoteCall) => RemoteAnswer {
  return (call) => {
    switch (call.pathname) {
      case '/api/v1/device-access/authorization/start':
        return {
          status: 200,
          json: { userCode: 'KEEC-OTES-TAAA-0001', secret: 's'.repeat(43), expiresAt: futureIso() }
        };
      case '/api/v1/device-access/authorization/status':
        return { status: 200, json: { state: state.authorizationState } };
      case '/api/v1/device-access/authorization/cancel':
        return { status: 200, json: {} };
      case '/api/v1/device-access/preview':
        return {
          status: 200,
          json: {
            accountId: ACCOUNT_ID,
            displayName: '云端用户',
            tenantId: TENANT_ID,
            expiresAt: futureIso()
          }
        };
      case '/api/v1/connectors/devices/pairing/consume':
        return {
          status: 200,
          json: {
            accountId: ACCOUNT_ID,
            tenantId: TENANT_ID,
            deviceId: DEVICE_ID,
            expiresAt: null,
            generation: 1
          }
        };
      case '/api/v1/device-access/identity':
        if (state.identityStatus !== 200) return { status: state.identityStatus };
        return {
          status: 200,
          json: {
            accountId: ACCOUNT_ID,
            deviceId: DEVICE_ID,
            enterprises: [{ id: TENANT_ID, name: '测试企业' }]
          }
        };
      case '/api/v1/device-access/revoke':
        if (state.revokeStatus !== 200) return { status: state.revokeStatus };
        return { status: 200, json: {} };
      default:
        return { status: 404 };
    }
  };
}

describe('data: extracted shared account-connection flow (isolated SQLite + scripted remote)', () => {
  it('runs the pending authorization state machine, replacing a pending handoff via remote cancel', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-conn-flow-'));
    try {
      const aad = new BindingAadSecrets();
      const state = {
        authorizationState: 'pending' as const,
        revokeStatus: 200,
        identityStatus: 200
      };
      const world = await openWorld(join(directory, 'keeco.sqlite3'), aad, enterpriseScript(state));
      try {
        // Before any start: honestly idle, no remote call.
        expect(await invoke(world, 'account.connection.authorization.status', null)).toEqual({
          state: 'idle'
        });
        expect(world.calls).toHaveLength(0);

        const started = (await invoke(world, 'account.connection.authorization.start', {
          origin: ORIGIN
        })) as Record<string, unknown>;
        expect(started['state']).toBe('pending');
        expect(started['userCode']).toBe('KEEC-OTES-TAAA-0001');
        expect(started['verificationUrl']).toBe(`${ORIGIN}/device/authorize`);
        expect(typeof started['expiresAt']).toBe('string');
        expect(await invoke(world, 'account.connection.authorization.status', null)).toEqual({
          state: 'pending'
        });

        // A SECOND start cancels the previous handoff remotely first.
        const second = (await invoke(world, 'account.connection.authorization.start', {
          origin: ORIGIN
        })) as Record<string, unknown>;
        expect(second['state']).toBe('pending');
        expect(
          world.calls.filter((call) => call.pathname.endsWith('/authorization/cancel'))
        ).toHaveLength(1);

        expect(await invoke(world, 'account.connection.authorization.cancel', null)).toEqual({
          state: 'canceled'
        });
        expect(
          world.calls.filter((call) => call.pathname.endsWith('/authorization/cancel'))
        ).toHaveLength(2);
        expect(await invoke(world, 'account.connection.authorization.status', null)).toEqual({
          state: 'idle'
        });
      } finally {
        await world.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('an approved status completes the connection once and lists it available', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-conn-flow-'));
    try {
      const aad = new BindingAadSecrets();
      const state = {
        authorizationState: 'approved' as const,
        revokeStatus: 200,
        identityStatus: 200
      };
      const world = await openWorld(join(directory, 'keeco.sqlite3'), aad, enterpriseScript(state));
      try {
        await invoke(world, 'account.connection.authorization.start', { origin: ORIGIN });
        expect(await invoke(world, 'account.connection.authorization.status', null)).toEqual({
          state: 'connected'
        });

        // The consume handshake ran EXACTLY once; the presented device key is
        // the injected 32-byte base64url material.
        const consume = world.calls.filter((call) => call.pathname.endsWith('/pairing/consume'));
        expect(consume).toHaveLength(1);
        expect(consume[0]!.body['deviceKey']).toMatch(/^[A-Za-z0-9_-]{43}$/u);
        expect(consume[0]!.body['metadata']).toEqual({
          ip: null,
          userAgent: 'keeco-shared-flow-test'
        });

        // Re-polling answers connected WITHOUT a second consume.
        expect(await invoke(world, 'account.connection.authorization.status', null)).toEqual({
          state: 'connected'
        });
        expect(
          world.calls.filter((call) => call.pathname.endsWith('/pairing/consume'))
        ).toHaveLength(1);

        const list = (await invoke(world, 'account.connection.list', null)) as Record<
          string,
          unknown
        >;
        expect(list['mode']).toBe('local');
        const connections = list['connections'] as Record<string, unknown>[];
        expect(connections).toHaveLength(1);
        expect(connections[0]).toMatchObject({
          accountId: ACCOUNT_ID,
          deviceId: DEVICE_ID,
          baseUrl: ORIGIN,
          state: 'connected',
          availability: 'available'
        });
        expect(connections[0]!['enterprises']).toEqual([{ id: TENANT_ID, name: '测试企业' }]);
      } finally {
        await world.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('the keeco-connect: code lane previews without writing, then connects on confirmation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-conn-flow-'));
    try {
      const aad = new BindingAadSecrets();
      const state = {
        authorizationState: 'pending' as const,
        revokeStatus: 200,
        identityStatus: 200
      };
      const world = await openWorld(join(directory, 'keeco.sqlite3'), aad, enterpriseScript(state));
      try {
        const code = connectCode('pairing-secret-1');
        const preview = (await invoke(world, 'account.connection.preview', {
          authorizationCode: code
        })) as Record<string, unknown>;
        expect(preview).toMatchObject({
          accountId: ACCOUNT_ID,
          displayName: '云端用户',
          tenantId: TENANT_ID,
          baseUrl: ORIGIN
        });
        // Preview writes NOTHING durable.
        const before = (await invoke(world, 'account.connection.list', null)) as Record<
          string,
          unknown
        >;
        expect(before['connections']).toEqual([]);

        // A wrong confirmation account (legacy-reference fixture) is refused —
        // the flow's own message.
        const wrong = (await invoke(world, 'account.connection.connect', {
          authorizationCode: code,
          confirmAccountId: 'acct:someone-else'
        })) as Record<string, unknown>;
        expect(wrong).toMatchObject({
          ok: false,
          code: 'connection_not_completed',
          status: 409,
          message: '请确认经 Web 核验的账号后再连接。'
        });

        // The flow's INTERNAL sentinel is NOT acceptable from the UI lane: the
        // shared deviceAuthorizationInputSchema refuses it at the entry (400),
        // and only authorizationStatus may supply it after a remote approval.
        const sentinel = (await invoke(world, 'account.connection.connect', {
          authorizationCode: code,
          confirmAccountId: 'web-approved'
        })) as Record<string, unknown>;
        expect(sentinel).toMatchObject({
          ok: false,
          code: 'invalid_authorization',
          status: 400
        });

        const connected = (await invoke(world, 'account.connection.connect', {
          authorizationCode: code,
          confirmAccountId: ACCOUNT_ID
        })) as Record<string, unknown>;
        expect(connected).toEqual({ connected: true, accountId: ACCOUNT_ID });

        // A garbage body is the distinct 400 invalid_authorization verdict.
        const garbage = (await invoke(world, 'account.connection.connect', {
          authorizationCode: 123
        })) as Record<string, unknown>;
        expect(garbage).toMatchObject({
          ok: false,
          code: 'invalid_authorization',
          status: 400,
          message: '授权码格式无效。'
        });
      } finally {
        await world.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('a refused remote revoke leaves a DURABLE proof a reopened host completes with the original key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-conn-flow-'));
    const path = join(directory, 'keeco.sqlite3');
    try {
      const aad = new BindingAadSecrets();
      const state = {
        authorizationState: 'pending' as const,
        revokeStatus: 500,
        identityStatus: 200
      };
      const first = await openWorld(path, aad, enterpriseScript(state));
      let connectionId = '';
      let originalKey: string | null = null;
      try {
        const connected = (await invoke(first, 'account.connection.connect', {
          authorizationCode: connectCode('durable-proof-1'),
          confirmAccountId: ACCOUNT_ID
        })) as Record<string, unknown>;
        expect(connected).toEqual({ connected: true, accountId: ACCOUNT_ID });
        const list = (await invoke(first, 'account.connection.list', null)) as Record<
          string,
          unknown
        >;
        connectionId = (list['connections'] as Record<string, unknown>[])[0]!['id'] as string;

        // The remote refuses: the suspension proof is PERSISTED and the
        // verdict is the honest pending — never a fake revoked.
        expect(await invoke(first, 'account.connection.revoke', { connectionId })).toEqual({
          state: 'revocation_pending'
        });
        const refused = first.calls.filter((call) =>
          call.pathname.endsWith('/device-access/revoke')
        );
        expect(refused).toHaveLength(1);
        originalKey = refused[0]!.bearer;
        expect(originalKey).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      } finally {
        await first.close();
      }

      // RESTART: a brand-new driver + stores over the same file, the SAME
      // keystore, and a remote that now confirms. The revoke must complete
      // from the SEALED durable proof — the same original device key.
      state.revokeStatus = 200;
      const second = await openWorld(path, aad, enterpriseScript(state));
      try {
        expect(await invoke(second, 'account.connection.revoke', { connectionId })).toEqual({
          state: 'revoked'
        });
        const confirmed = second.calls.filter((call) =>
          call.pathname.endsWith('/device-access/revoke')
        );
        expect(confirmed).toHaveLength(1);
        expect(confirmed[0]!.bearer).toBe(originalKey);
        // Re-revoking an already-finished connection stays revoked.
        expect(await invoke(second, 'account.connection.revoke', { connectionId })).toEqual({
          state: 'revoked'
        });
        // A finished revocation stays stored for that retry, but it is not a live connection.
        const list = (await invoke(second, 'account.connection.list', null)) as Record<
          string,
          unknown
        >;
        expect(list['connections']).toEqual([]);
      } finally {
        await second.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('a connecting row with NO persisted proof is finished locally — no remote revoke invented', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-conn-flow-'));
    try {
      const aad = new BindingAadSecrets();
      const state = {
        authorizationState: 'pending' as const,
        revokeStatus: 200,
        identityStatus: 200
      };
      const world = await openWorld(join(directory, 'keeco.sqlite3'), aad, enterpriseScript(state));
      try {
        // The keystore refuses the suspension seal: the row stays connecting
        // with NO proof persisted (the unrecoverable window the core guards).
        aad.armSealFailure();
        const refused = (await invoke(world, 'account.connection.connect', {
          authorizationCode: connectCode('no-proof-1'),
          confirmAccountId: ACCOUNT_ID
        })) as Record<string, unknown>;
        expect(refused).toMatchObject({ ok: false, status: 409 });

        const list = (await invoke(world, 'account.connection.list', null)) as Record<
          string,
          unknown
        >;
        const connections = list['connections'] as Record<string, unknown>[];
        expect(connections).toHaveLength(1);
        expect(connections[0]!['state']).toBe('connecting');
        const connectionId = connections[0]!['id'] as string;

        const revokeCallsBefore = world.calls.filter((call) =>
          call.pathname.endsWith('/device-access/revoke')
        ).length;
        expect(await invoke(world, 'account.connection.revoke', { connectionId })).toEqual({
          state: 'revoked'
        });
        // Finished LOCALLY: the remote revoke endpoint was never contacted.
        expect(
          world.calls.filter((call) => call.pathname.endsWith('/device-access/revoke')).length
        ).toBe(revokeCallsBefore);
      } finally {
        await world.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses malformed payloads and unsafe origins exactly as the desktop ladder does', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-conn-flow-'));
    try {
      const aad = new BindingAadSecrets();
      const state = {
        authorizationState: 'pending' as const,
        revokeStatus: 200,
        identityStatus: 200
      };
      const world = await openWorld(join(directory, 'keeco.sqlite3'), aad, enterpriseScript(state));
      try {
        // An unsafe origin is the flow's admission decision, surfaced as the
        // 409 device_authorization_not_completed verdict with its message.
        const unsafe = (await invoke(world, 'account.connection.authorization.start', {
          origin: 'http://cloud.test'
        })) as Record<string, unknown>;
        expect(unsafe).toMatchObject({
          ok: false,
          code: 'device_authorization_not_completed',
          status: 409,
          message: '授权地址必须是安全的 HTTPS 服务。'
        });
        // Loopback HTTP is admissible.
        const loopback = (await invoke(world, 'account.connection.authorization.start', {
          origin: 'http://127.0.0.1'
        })) as Record<string, unknown>;
        expect(loopback['state']).toBe('pending');

        // Payload-shape violations are entry failures (typed, degraded by the
        // engine), never silently coerced business results.
        await expect(
          invoke(world, 'account.connection.authorization.start', { origin: '' })
        ).rejects.toThrow('the entry payload does not match its allowed shape');
        await expect(
          invoke(world, 'account.connection.revoke', { connectionId: '' })
        ).rejects.toThrow('the entry payload does not match its allowed shape');
        await expect(
          invoke(world, 'account.connection.list', { unexpected: true })
        ).rejects.toThrow('the entry payload does not match its allowed shape');

        // Revoking an id that names nothing is the honest 404.
        const missing = (await invoke(world, 'account.connection.revoke', {
          connectionId: 'no-such-connection'
        })) as Record<string, unknown>;
        expect(missing).toMatchObject({ ok: false, code: 'not_found', status: 404 });
      } finally {
        await world.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('answers the typed 401 for every entry when no local account is live', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-conn-flow-'));
    const path = join(directory, 'keeco.sqlite3');
    try {
      const aad = new BindingAadSecrets();
      const remote = scriptedRemote(() => ({ status: 200, json: {} }));
      const binding = new NodeSqliteBinding(path, new DatabaseSync(path));
      const driver = MobileSqliteDriver.open(binding);
      const services = await openTrustedAccountConnections(driver, aad, {
        deviceName: 'KeeCo 测试',
        userAgent: 'keeco-shared-flow-test',
        newDeviceKey: () => randomBytes(32).toString('base64url'),
        crypto: {
          sha256Hex,
          randomUrlSafeToken: () => randomBytes(32).toString('base64url')
        },
        fetchImpl: remote.fetch
      });
      // resolveCurrent answers null: no live local account.
      const entries = buildTrustedAccountConnectionEntries(
        driver,
        () => services,
        async () => null
      );
      try {
        for (const [name, payload] of [
          ['account.connection.list', null],
          ['account.connection.authorization.start', { origin: ORIGIN }],
          ['account.connection.authorization.status', null],
          ['account.connection.authorization.cancel', null],
          ['account.connection.preview', { authorizationCode: connectCode('x') }],
          ['account.connection.connect', { authorizationCode: connectCode('x') }],
          ['account.connection.revoke', { connectionId: 'any' }]
        ] as const) {
          const refusal = (await entries.get(name)!(payload)) as Record<string, unknown>;
          expect(refusal, name).toMatchObject({
            ok: false,
            code: 'unauthenticated',
            status: 401
          });
        }
        // Nothing crossed to the remote.
        expect(remote.calls).toHaveLength(0);
      } finally {
        await driver.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

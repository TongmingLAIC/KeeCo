import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  openSqliteAccountIdentityStore,
  openSqliteDeviceTrustStore,
  type AccountUseCaseMetadata
} from '@keeco/identity';
import { createHostDelegationDirectory } from '../apps/api/src/local-entry.js';

/**
 * A01 composition slice (A04 request 13 second half, 2026-10-18): the host's
 * own DelegationTargetDirectory — the A02 endpoint registry consumed at the
 * personal-local composition root. Sources only, never executed during
 * development; one temporary owner database per test, nothing touches the
 * shared PostgreSQL schema.
 *
 * The endpointOf NULL CONTRACT itself is pinned in
 * personal-local-device-trust.test.ts (A02's registry suite); these cases pin
 * the ROUTING RULE built on top of it:
 *   - `device:<id>` → the registry's endpoint under the HOST's singleton
 *     tenant (the registry lives on this owner DB; the transport's
 *     delegation_scope_mismatch check requires exactly this tenant).
 *   - `cloud:<tenantId>` → the configured cloud origin under the SCOPE's own
 *     tenant; absent config ⇒ honestly unrouted.
 *   - `local:<tenantId>` and anything unrecognized ⇒ unrouted — a local
 *     target is never an HTTP hop, and no scope is ever guessed.
 *   - No credential is attached (03b pending): the transport sends no
 *     Authorization header and the target's fail-closed judge decides.
 */

const metadata = (deviceKey?: string): AccountUseCaseMetadata => ({
  ip: '127.0.0.1',
  userAgent: 'keeco-delegation-directory-test',
  deviceKey
});

const HINT = 'http://192.168.1.42:8443/edge';

async function openRegistry() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-directory-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  const clock = new Date('2026-10-18T10:00:00.000Z');
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 10 * 60_000,
    rememberMeTtlMs: 60 * 60_000,
    now: () => clock
  });
  const trust = await openSqliteDeviceTrustStore(db, { now: () => clock });
  const cleanup = async () => {
    try {
      await db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  return { db, accounts, trust, cleanup };
}

/** Pair an edge device carrying an endpoint hint, exactly the registry suite's shape. */
async function pairedWithHint(ctx: Awaited<ReturnType<typeof openRegistry>>) {
  const issuer = await ctx.accounts.localDefault(metadata('directory-issuer-key'));
  const issued = await ctx.trust.createPairingInvitation({
    token: issuer.login.token,
    purpose: 'device-connect'
  });
  const consumed = await ctx.trust.consumePairingInvitation({
    code: issued.code,
    deviceKey: 'directory-edge-key',
    metadata: metadata('directory-edge-key'),
    endpointHint: HINT
  });
  return { issuer, consumed };
}

describe('composition: host delegation target directory (device scope)', () => {
  it('routes device:<id> to the registry endpoint under the HOST tenant, credential-less', async () => {
    const ctx = await openRegistry();
    try {
      const { issuer, consumed } = await pairedWithHint(ctx);
      const hostTenantId = issuer.tenantId;
      const directory = createHostDelegationDirectory({
        endpoints: ctx.trust,
        resolveTenant: async () => hostTenantId
      });

      const endpoint = await directory.resolve(`device:${consumed.deviceId}`);
      // Tenant comes from the HOST's singleton actor — identity_login_devices
      // carries no tenant column; every device this registry knows belongs to
      // this owner. baseUrl is the registry's normalized spelling, never a guess.
      expect(endpoint).toEqual({
        // The registry stores the hint's normalized spelling verbatim — the
        // hint carries no trailing slash, so neither does the route. (A02's
        // registry suite pins endpointOf to this exact value; the old
        // expectation here added a slash the store never wrote.)
        baseUrl: 'http://192.168.1.42:8443/edge',
        tenantId: hostTenantId
      });
      // 03b pending composition choice, pinned: no credential provider is
      // attached, so the transport sends no Authorization header and the
      // TARGET's fail-closed judge decides.
      expect(endpoint && Object.hasOwn(endpoint, 'credential')).toBe(false);

      // An unlearned device id routes nowhere — null, never an error.
      expect(await directory.resolve(`device:${newEntityId()}`)).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('answers null pre-bootstrap even when the registry holds the endpoint', async () => {
    const ctx = await openRegistry();
    try {
      const { consumed } = await pairedWithHint(ctx);
      const directory = createHostDelegationDirectory({
        endpoints: ctx.trust,
        resolveTenant: async () => null // no actor yet — the host routes nowhere
      });
      expect(await directory.resolve(`device:${consumed.deviceId}`)).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it("passes the registry's null verdict through for blocked and fully-expired devices", async () => {
    const ctx = await openRegistry();
    try {
      const { issuer, consumed } = await pairedWithHint(ctx);
      const directory = createHostDelegationDirectory({
        endpoints: ctx.trust,
        resolveTenant: async () => issuer.tenantId
      });

      // Blocked (revoked): the row stays but steers nothing.
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_login_devices SET blocked_at='2026-10-18T10:01:00.000Z' WHERE id=?",
          params: [consumed.deviceId]
        }
      ]);
      expect(await directory.resolve(`device:${consumed.deviceId}`)).toBeNull();
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_login_devices SET blocked_at=NULL WHERE id=?',
          params: [consumed.deviceId]
        }
      ]);

      // Every generation past its offline hard deadline: untrusted again.
      await ctx.db.transaction([
        {
          sql: "UPDATE identity_device_credential_generations SET expires_at='2026-10-18T10:00:00.000Z' WHERE device_id=?",
          params: [consumed.deviceId]
        }
      ]);
      expect(await directory.resolve(`device:${consumed.deviceId}`)).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('composition: host delegation target directory (cloud / local / unknown scopes)', () => {
  it('routes cloud:<tenantId> to the configured origin under the SCOPE tenant', async () => {
    const ctx = await openRegistry();
    try {
      const { issuer } = await pairedWithHint(ctx);
      // The host's own tenant differs from the cloud tenant in the scope on
      // purpose: the cloud tenant is taken from the SCOPE, never from the host.
      const cloudTenantId = newEntityId();
      const directory = createHostDelegationDirectory({
        endpoints: ctx.trust,
        resolveTenant: async () => issuer.tenantId,
        cloudOrigin: 'https://cloud.example.com'
      });

      expect(await directory.resolve(`cloud:${cloudTenantId}`)).toEqual({
        baseUrl: 'https://cloud.example.com',
        tenantId: cloudTenantId
      });
    } finally {
      await ctx.cleanup();
    }
  });

  it('answers null for cloud scopes without a configured origin (honestly unrouted)', async () => {
    const ctx = await openRegistry();
    try {
      const { issuer } = await pairedWithHint(ctx);
      const directory = createHostDelegationDirectory({
        endpoints: ctx.trust,
        resolveTenant: async () => issuer.tenantId
        // cloudOrigin deliberately absent — infrastructure YAML decides.
      });
      expect(await directory.resolve(`cloud:${newEntityId()}`)).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });

  it('never routes local:<tenantId> or unrecognized scopes — not even to the cloud origin', async () => {
    const ctx = await openRegistry();
    try {
      const { issuer } = await pairedWithHint(ctx);
      const directory = createHostDelegationDirectory({
        endpoints: ctx.trust,
        resolveTenant: async () => issuer.tenantId,
        cloudOrigin: 'https://cloud.example.com'
      });
      // A local target is a local owner, never an HTTP hop: R01 reconcile
      // holds the durable facts and retries later.
      expect(await directory.resolve(`local:${issuer.tenantId}`)).toBeNull();
      // Unrecognized shapes route nowhere — no default endpoint, ever.
      expect(await directory.resolve('garbage')).toBeNull();
      expect(await directory.resolve('device:')).toBeNull();
      expect(await directory.resolve('cloud:')).toBeNull();
      expect(await directory.resolve('')).toBeNull();
      expect(await directory.resolve('DEVICE:upper-case')).toBeNull();
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('composition: host delegation target directory (config seam)', () => {
  // The routing rule never parses YAML: AppConfig.personal.cloudOrigin is its
  // single source, and the strict schema's origin-only refine is the only
  // writer. These cases pin the seam — an admitted origin routes, and a
  // path/query-bearing value never reaches a directory because loadConfig
  // refuses it first.

  async function writeConfig(
    cloudOriginLine: string
  ): Promise<{ directory: string; configPath: string }> {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-directory-config-'));
    const configPath = join(directory, 'local.yaml');
    // dataRoot is required and must be absolute — the temp directory is.
    await writeFile(
      configPath,
      ['personal:', `  dataRoot: ${join(directory, 'data')}`, cloudOriginLine].join('\n'),
      'utf8'
    );
    return { directory, configPath };
  }

  it('admits an origin-only cloudOrigin and routes it for cloud scopes', async () => {
    const { loadConfig } = await import('@keeco/config');
    const { directory, configPath } = await writeConfig('  cloudOrigin: https://cloud.example.com');
    try {
      const loaded = await loadConfig(configPath);
      expect(loaded.personal?.cloudOrigin).toBe('https://cloud.example.com');
      const cloudOrigin = loaded.personal?.cloudOrigin;
      if (!cloudOrigin) throw new Error('Expected configured cloud origin');
      const adapter = createHostDelegationDirectory({
        endpoints: { endpointOf: async () => null },
        resolveTenant: async () => 'tenant-seam',
        cloudOrigin
      });
      expect(await adapter.resolve('cloud:tenant-seam')).toEqual({
        baseUrl: 'https://cloud.example.com',
        tenantId: 'tenant-seam'
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses path-, query-, and credential-bearing cloudOrigin values before routing', async () => {
    const { loadConfig } = await import('@keeco/config');
    for (const value of [
      'https://cloud.example.com/api/v1', // a base URL, not an origin
      'https://cloud.example.com/?x=1', // query
      'https://user:pass@cloud.example.com', // embedded credentials
      'ftp://cloud.example.com', // not http(s)
      'not a url'
    ]) {
      const { directory, configPath } = await writeConfig(`  cloudOrigin: '${value}'`);
      try {
        await expect(loadConfig(configPath)).rejects.toThrow(/personal.cloudOrigin/);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
});

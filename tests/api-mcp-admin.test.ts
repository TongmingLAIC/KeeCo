import { consoleFixture } from './helpers/console-plugins.js';
import { newEntityId } from '@keeco/ids';
import { managementCookie } from './helpers/account-world.js';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { configSchema, loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import {
  IdentityService,
  SqlIdentityStore,
  AccountIdentityService,
  LoginThrottle
} from '@keeco/identity';
import { ArtifactService, FsBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import {
  pgPluginPlatformStore,
  PluginPlatformService,
  StandardPluginService
} from '@keeco/plugin-platform';
import { generateMasterKey } from '@keeco/secrets';
import type { InvocationContext } from '@keeco/protocol-mcp';

import { buildSupply } from './fixtures/mcp-installed/helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { pgPluginOwner } from '@keeco/identity';
import {
  registerTrustedPluginExecutor,
  trustedPluginExecutors,
  unregisterTrustedPluginExecutorInstance
} from '../apps/api/src/plugin-execution.js';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

/**
 * P25d round-25 HTTP management surface: approval/revocation of installed MCP
 * connections and the elicitation decision port. The app assembles the real
 * owner (PG stores, SecretsBox, artifact bytes) — approvals are seeded through
 * test-side service instances over the SAME schema and blob directory, and the
 * identity plane follows the standard wiring-test topology (memory sessions +
 * mirrored PG directory subjects).
 */

const defaultTenantId = newEntityId();
const foreignTenantId = newEntityId();
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfigPath = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfigPath) ? describe : describe.skip;

let pgDatabase: DatabaseConfig | null = null;
const sharedBlobDir = mkdtempSync(join(tmpdir(), 'keeco-mcp-admin-isolated-'));
let sharedConsoles: ReturnType<typeof consoleFixture> | undefined;
let isolatedDatabase: DatabaseConfig | null = null;
afterAll(async () => {
  rmSync(sharedBlobDir, { recursive: true, force: true });
  if (!isolatedDatabase) return;
  const cleanupPool = createPool(isolatedDatabase, () => {});
  try {
    // Generated locally below; never a user-supplied schema identifier.
    await cleanupPool.query(`DROP SCHEMA IF EXISTS "${isolatedDatabase.schema}" CASCADE`);
  } finally {
    await cleanupPool.end();
  }
});
async function pgDatabaseOnce(): Promise<DatabaseConfig> {
  if (pgDatabase) return pgDatabase;
  const fileConfig = await loadConfig(databaseConfigPath);
  if (!fileConfig.database) throw new Error('Integration database is not configured');
  // Independent check processes must not share tenant/role authorization state.
  isolatedDatabase = {
    ...fileConfig.database,
    schema: `mcp_admin_${randomBytes(6).toString('hex')}`
  };
  const connection = new URL(isolatedDatabase.connectionString);
  connection.searchParams.set(
    'options',
    `-c search_path=${isolatedDatabase.schema} -c transaction_timeout=30s`
  );
  isolatedDatabase.connectionString = connection.toString();
  const setup = createPool(isolatedDatabase, () => {});
  try {
    await migrateTestSchema(setup, isolatedDatabase.schema);
  } finally {
    await setup.end();
  }
  pgDatabase = isolatedDatabase;
  return pgDatabase;
}

type Built = Awaited<ReturnType<typeof buildApp>>;

async function appWithPgIdentity(roles: string[] = ['tenant_admin'], tenantId = defaultTenantId) {
  const database = await pgDatabaseOnce();
  const accountPool = createPool(database, () => {});
  cleanup.push(() => accountPool.end());
  const identityStore = new SqlIdentityStore(postgresEngine(accountPool, { detached: true }));
  const accounts = new AccountIdentityService(accountPool, {
    sessionTtlMs: 3_600_000,
    rememberMeTtlMs: 86_400_000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 })
  });
  cleanup.push(async () => accounts.close());
  const identity = new IdentityService({
    store: identityStore,
    tenantId
  });
  const email = `mcp-admin-${randomBytes(4).toString('hex')}@example.com`;
  const user = await identity.createUser({
    email,
    displayName: 'Operator',
    password: 'operator-password-1',
    roles
  });
  const blobDir = sharedBlobDir;
  const built = await buildApp(
    configSchema.parse({
      consolePlugins: (await (sharedConsoles ??= consoleFixture(blobDir))).config,
      logging: { level: 'silent' },
      runtime: { tenantId },
      database,
      artifacts: { directory: blobDir },
      secrets: { masterKey: generateMasterKey() }
    }),
    {}
  );
  cleanup.push(() => built.app.close());
  const login = await accounts.login({
    email,
    password: 'operator-password-1',
    ip: null,
    userAgent: null
  });
  if (!login) throw new Error('test login failed');

  return {
    server: built.app,
    built: built as Built,
    cookie: roles.some((role) => role === 'tenant_admin' || role === 'system_admin')
      ? await managementCookie(
          built.app,
          `keeco_session=${login.token}`,
          'operator-password-1',
          tenantId
        )
      : `keeco_session=${login.token}`,
    blobDir,
    userId: user.id
  };
}

/**
 * Seeds a standard package (mcp-server component declaring `url`) and one
 * installation through test-side instances over the same schema/blobs the app
 * reads — the same state the plugin-platform HTTP surface would have created.
 */
async function seedInstalledMcpPackage(
  database: DatabaseConfig,
  blobDir: string,
  subjectId: string,
  url: string,
  tenantId = defaultTenantId
) {
  const pool = createPool({ ...database, maxConnections: 2 }, () => {});
  cleanup.push(() => pool.end());
  const artifacts = new ArtifactService(
    new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
    new FsBlobStore(blobDir)
  );
  const service = new StandardPluginService(
    pgPluginPlatformStore(pool, (tenantId) => pgPluginOwner(pool, tenantId)),
    {
      artifacts,
      authority: { authorize: () => Promise.resolve(true) }
    }
  );
  const actor = { tenantId, subjectId, subjectKind: 'user' as const };
  // A unique package key per run: the content-addressed artifact is then
  // genuinely new, so its bytes are uploaded into THIS run's blob directory —
  // a reused key/digest would dedupe against shared PG metadata whose bytes
  // live in a long-deleted tmpdir (owner reads artifact_unavailable), and a
  // changed head would collide with expectedHeadDigest null.
  const revision = await service.importPackage(
    actor,
    buildSupply(url, { name: `mcp-admin-${randomBytes(6).toString('hex')}` }),
    `delivery-${randomBytes(4).toString('hex')}`,
    null
  );
  const installation = await service.install(actor, {
    packageId: revision.packageId,
    idempotencyKey: `install-${randomBytes(4).toString('hex')}`
  });
  return { revision, installation };
}

const ENDPOINT = 'https://mcp.example.com/server';
const APPROVE_BODY = {
  componentId: 'mcp:remote',
  url: ENDPOINT,
  addresses: ['93.184.216.34'],
  allowPrivateNetwork: false,
  tools: ['echo', 'whoami'],
  headers: { Authorization: 'Bearer operator-secret' }
};

const post = (server: FastifyInstance, url: string, cookie: string, payload: unknown) =>
  server.inject({
    method: 'POST',
    url,
    headers: { cookie, 'x-keeco-credential-audience': 'management' },
    payload: payload as never
  });

describePg('installed MCP admin HTTP surface (P25d round 25)', () => {
  it('rejects a duplicate executor key across extension and local composition', async () => {
    const blobDir = mkdtempSync(join(tmpdir(), 'keeco-mcp-duplicate-'));
    const extension = { pluginKey: 'overlap-probe', version: '1.0.0', operations: [] };
    registerTrustedPluginExecutor(extension);
    try {
      // B03 registry semantics: the second owner registers in the LIVE
      // registry; the refusal is the target-level ambiguity (one key, two
      // owners) — the capability reads undeclared rather than executing
      // either. buildApp itself succeeds; the shadow contract is asserted
      // through the registry: a second DIFFERENT executor at the same key
      // throws.
      expect(() => registerTrustedPluginExecutor({ ...extension, version: '2.0.0' })).toThrow(
        /already registered/
      );
      expect(trustedPluginExecutors()).toContain(extension);
    } finally {
      unregisterTrustedPluginExecutorInstance(extension);
      if (blobDir !== sharedBlobDir) rmSync(blobDir, { recursive: true, force: true });
    }
  });

  it('closes a prepared plugin owner when API assembly fails before close hooks', async () => {
    const database = await pgDatabaseOnce();
    const closeOwner = vi.spyOn(PluginPlatformService.prototype, 'close');
    try {
      await expect(
        buildApp(
          configSchema.parse({
            logging: { level: 'silent' },
            database,
            composition: { api: [{ id: 'keeco-budget', disabled: true }] }
          })
        )
      ).rejects.toThrow(/disabled|已禁用/);
      expect(closeOwner).toHaveBeenCalledTimes(1);
    } finally {
      closeOwner.mockRestore();
    }
  });

  it('keeps built-in MCP executors inside each overlapping API composition', async () => {
    const database = await pgDatabaseOnce();
    const blobDir = sharedBlobDir;
    const config = configSchema.parse({
      logging: { level: 'silent' },
      runtime: { tenantId: defaultTenantId },
      database,
      artifacts: { directory: blobDir },
      secrets: { masterKey: generateMasterKey() },
      mcp: { servedPackages: ['overlap-probe'] }
    });
    const initialExecutors = [...trustedPluginExecutors()];
    let first: Awaited<ReturnType<typeof buildApp>> | null = null;
    let second: Awaited<ReturnType<typeof buildApp>> | null = null;
    try {
      first = await buildApp(config);
      second = await buildApp(config);
      expect(trustedPluginExecutors()).toEqual(initialExecutors);
      await first.app.close();
      first = null;
      expect((await second.app.inject('/api/v1/system')).statusCode).toBe(200);
      expect(trustedPluginExecutors()).toEqual(initialExecutors);
    } finally {
      await second?.app.close();
      await first?.app.close();
      if (blobDir !== sharedBlobDir) rmSync(blobDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('requires a session and the mcp.approve grant on every route', async () => {
    const admin = await appWithPgIdentity(['tenant_admin']);
    const member = await appWithPgIdentity(['member']);
    const anonymous = await admin.server.inject({ url: '/api/v1/mcp/approvals' });
    expect(anonymous.statusCode).toBe(401);
    for (const cookie of [member.cookie]) {
      expect(
        (
          await member.server.inject({
            url: '/api/v1/mcp/approvals',
            headers: { cookie, 'x-keeco-credential-audience': 'management' }
          })
        ).statusCode
      ).toBe(403);
      expect(
        (await post(member.server, '/api/v1/mcp/approvals', cookie, APPROVE_BODY)).statusCode
      ).toBe(403);
      expect(
        (await post(member.server, '/api/v1/mcp/approvals/revoke', cookie, {})).statusCode
      ).toBe(403);
      expect(
        (
          await member.server.inject({
            url: '/api/v1/mcp/input-requests',
            headers: { cookie, 'x-keeco-credential-audience': 'management' }
          })
        ).statusCode
      ).toBe(403);
      expect(
        (await post(member.server, '/api/v1/mcp/input-requests/decide', cookie, {})).statusCode
      ).toBe(403);
    }
    const denied = await post(member.server, '/api/v1/mcp/approvals', member.cookie, APPROVE_BODY);
    expect(denied.json().error.code).toBe('management_session_required');
    // The admin's tenant lists cleanly for an installation that never existed
    // (the shared integration schema may carry residue from earlier runs).
    const empty = await admin.server.inject({
      url: `/api/v1/mcp/approvals?installationId=ins_never_${randomBytes(4).toString('hex')}`,
      headers: { cookie: admin.cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ data: [] });
  }, 60_000);

  it('approves, lists, re-approves and revokes through the real owner over PG', async () => {
    const database = await pgDatabaseOnce();
    const { server, cookie, blobDir, userId } = await appWithPgIdentity(['tenant_admin']);
    const { revision, installation } = await seedInstalledMcpPackage(
      database,
      blobDir,
      userId,
      ENDPOINT
    );
    const body = {
      ...APPROVE_BODY,
      installationId: installation.id,
      packageDigest: revision.digest,
      expectedRevision: null
    };
    const created = await post(server, '/api/v1/mcp/approvals', cookie, body);
    expect(created.statusCode).toBe(201);
    const approval = created.json().data;
    expect(approval).toMatchObject({
      tenantId: defaultTenantId,
      installationId: installation.id,
      componentId: 'mcp:remote',
      packageDigest: revision.digest,
      revision: 1,
      status: 'approved',
      url: ENDPOINT
    });
    // Secret material never leaves the surface — not even sealed.
    expect(JSON.stringify(approval)).not.toContain('sealedHeaders');
    expect(JSON.stringify(approval)).not.toContain('operator-secret');
    expect(approval.principal).toMatchObject({
      tenantId: defaultTenantId,
      workspaceId: 'default',
      subjectId: userId,
      subjectKind: 'user'
    });

    const listed = await server.inject({
      url: '/api/v1/mcp/approvals',
      headers: { cookie, 'x-keeco-credential-audience': 'management' }
    });
    // The shared schema may carry residue; this run's approval must be present.
    expect((listed.json().data as { id: string }[]).map((row) => row.id)).toContain(approval.id);
    expect(JSON.stringify(listed.json())).not.toContain('sealedHeaders');
    const filtered = await server.inject({
      url: `/api/v1/mcp/approvals?installationId=${installation.id}`,
      headers: { cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(filtered.json().data).toHaveLength(1);
    const missed = await server.inject({
      url: '/api/v1/mcp/approvals?installationId=ins_other',
      headers: { cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(missed.json().data).toHaveLength(0);

    // Optimistic concurrency: a stale null revision conflicts; the current one re-approves.
    const stale = await post(server, '/api/v1/mcp/approvals', cookie, body);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('approval_conflict');
    const renewed = await post(server, '/api/v1/mcp/approvals', cookie, {
      ...body,
      expectedRevision: 1
    });
    expect(renewed.statusCode).toBe(201);
    expect(renewed.json().data.revision).toBe(2);

    const conflictedRevoke = await post(server, '/api/v1/mcp/approvals/revoke', cookie, {
      installationId: installation.id,
      componentId: 'mcp:remote',
      packageDigest: revision.digest,
      expectedRevision: 1
    });
    expect(conflictedRevoke.statusCode).toBe(409);
    expect(conflictedRevoke.json().error.code).toBe('approval_conflict');
    const revoked = await post(server, '/api/v1/mcp/approvals/revoke', cookie, {
      installationId: installation.id,
      componentId: 'mcp:remote',
      packageDigest: revision.digest,
      expectedRevision: 2
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data).toMatchObject({ status: 'revoked', revision: 3 });
    // Revocation dropped the sealed credential.
    expect(JSON.stringify(revoked.json())).not.toContain('operator-secret');
  });

  it("V85: a principal never sees another tenant's plugins, credentials or diagnostics", async () => {
    const database = await pgDatabaseOnce();
    // Two full apps over one schema — one per tenant — so every assertion
    // rides the REAL routes and stores, no test-side handles.
    const localApp = await appWithPgIdentity(['tenant_admin'], defaultTenantId);
    const foreignApp = await appWithPgIdentity(['tenant_admin'], foreignTenantId);
    const foreignUrl = 'https://foreign.example.com/server';
    const { revision, installation } = await seedInstalledMcpPackage(
      database,
      foreignApp.blobDir,
      foreignApp.userId,
      foreignUrl,
      foreignTenantId
    );
    const approved = await post(foreignApp.server, '/api/v1/mcp/approvals', foreignApp.cookie, {
      ...APPROVE_BODY,
      url: foreignUrl,
      addresses: ['93.184.216.34'],
      installationId: installation.id,
      packageDigest: revision.digest,
      expectedRevision: null
    });
    expect(approved.statusCode).toBe(201);
    expect(approved.json().data).toMatchObject({ tenantId: foreignTenantId, status: 'approved' });

    // The foreign tenant sees its own approval — the row demonstrably exists,
    // so the local emptiness below is SCOPING, not absence.
    const foreignList = await foreignApp.server.inject({
      url: `/api/v1/mcp/approvals?installationId=${installation.id}`,
      headers: { cookie: foreignApp.cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(foreignList.json().data).toHaveLength(1);

    // The local principal's admin plane returns nothing of the foreign
    // tenant: not in the list, not through a direct filter, and no endpoint
    // or credential material anywhere in the payload.
    const localList = await localApp.server.inject({
      url: '/api/v1/mcp/approvals',
      headers: { cookie: localApp.cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(localList.statusCode).toBe(200);
    const localJson = JSON.stringify(localList.json());
    expect(localJson).not.toContain(installation.id);
    expect(localJson).not.toContain(foreignUrl);
    expect(localJson).not.toContain('sealedHeaders');
    const localFiltered = await localApp.server.inject({
      url: `/api/v1/mcp/approvals?installationId=${installation.id}`,
      headers: { cookie: localApp.cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(localFiltered.json().data).toHaveLength(0);
  }, 30_000);

  it('maps validation and service refusals to bounded error shapes', async () => {
    const { server, cookie } = await appWithPgIdentity(['tenant_admin']);
    const invalid = await post(server, '/api/v1/mcp/approvals', cookie, {
      installationId: 'ins_x'
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('mcp_invalid_request');
    const missing = await post(server, '/api/v1/mcp/approvals', cookie, {
      ...APPROVE_BODY,
      installationId: 'ins_missing',
      packageDigest: 'sha256:missing',
      expectedRevision: null
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('mcp_installation_missing');
    const missingRevoke = await post(server, '/api/v1/mcp/approvals/revoke', cookie, {
      installationId: 'ins_missing',
      componentId: 'mcp:remote',
      packageDigest: 'sha256:missing',
      expectedRevision: 1
    });
    expect(missingRevoke.statusCode).toBe(404);
    expect(missingRevoke.json().error.code).toBe('approval_missing');
  });

  it('parks peer elicitation until an authorized operator settles it over HTTP', async () => {
    const { server, built, cookie, userId } = await appWithPgIdentity(['tenant_admin']);
    const decisions = built.mcpInputDecisions;
    if (!decisions) throw new Error('decision registry not assembled');
    const invocation = {
      principal: {
        tenantId: defaultTenantId,
        workspaceId: 'default',
        subjectId: userId,
        subjectKind: 'user',
        source: 'http-session'
      }
    } as InvocationContext;
    const pending = decisions.decide({
      invocation,
      connectionId: 'mcpbind_test',
      intentId: 'intent-1',
      round: 0,
      nonce: 'nonce-1',
      request: { params: { message: 'Approve?' } },
      signal: new AbortController().signal
    });
    // Park one entry in another tenant: it must stay invisible here.
    const otherUser = decisions.decide({
      invocation: {
        ...invocation,
        principal: { ...invocation.principal, subjectId: 'other-user' }
      },
      connectionId: 'other',
      intentId: 'other',
      round: 0,
      nonce: 'other',
      request: {},
      signal: new AbortController().signal
    });
    const foreign = decisions.decide({
      invocation: {
        ...invocation,
        principal: { ...invocation.principal, tenantId: 'tenant-other' }
      },
      connectionId: 'mcpbind_foreign',
      intentId: 'intent-2',
      round: 0,
      nonce: 'nonce-2',
      request: {},
      signal: new AbortController().signal
    });
    const listed = await server.inject({
      url: '/api/v1/mcp/input-requests',
      headers: { cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(listed.statusCode).toBe(200);
    const rows = listed.json().data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      connectionId: 'mcpbind_test',
      intentId: 'intent-1',
      round: 0
    });
    expect(JSON.stringify(rows)).not.toContain('nonce-1');

    const settled = await post(server, '/api/v1/mcp/input-requests/decide', cookie, {
      requestId: rows[0].requestId,
      action: 'accept',
      content: { answer: 'yes' }
    });
    expect(settled.statusCode).toBe(200);
    await expect(pending).resolves.toEqual({
      nonce: 'nonce-1',
      action: 'accept',
      content: { answer: 'yes' }
    });

    const unknown = await post(server, '/api/v1/mcp/input-requests/decide', cookie, {
      requestId: 'mcpreq_missing',
      action: 'decline'
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe('input_request_missing');

    // An aborted call drops its pending entry; the parked promise resolves cancel.
    const abort = new AbortController();
    const cancellable = decisions.decide({
      invocation,
      connectionId: 'mcpbind_test',
      intentId: 'intent-3',
      round: 1,
      nonce: 'nonce-3',
      request: {},
      signal: abort.signal
    });
    abort.abort();
    await expect(cancellable).resolves.toEqual({ nonce: 'nonce-3', action: 'cancel' });
    const after = await server.inject({
      url: '/api/v1/mcp/input-requests',
      headers: { cookie, 'x-keeco-credential-audience': 'management' }
    });
    expect(after.json().data).toHaveLength(0);
    // The foreign-tenant entry was never listed nor settleable from here.
    const [privateRow] = await decisions.list(defaultTenantId, 'default', 'other-user');
    expect(
      await decisions.settle(
        privateRow!.requestId,
        defaultTenantId,
        'default',
        'accept',
        {},
        userId
      )
    ).toBe(false);
    expect(
      await decisions.settle(
        privateRow!.requestId,
        defaultTenantId,
        'default',
        'cancel',
        undefined,
        'other-user'
      )
    ).toBe(true);
    await expect(otherUser).resolves.toEqual({ nonce: 'other', action: 'cancel' });
    const [foreignRow] = await decisions.list('tenant-other', 'default', userId);
    expect(
      await decisions.settle(
        foreignRow!.requestId,
        defaultTenantId,
        'default',
        'cancel',
        undefined,
        userId
      )
    ).toBe(false);
    expect(
      await decisions.settle(
        foreignRow!.requestId,
        'tenant-other',
        'default',
        'cancel',
        undefined,
        userId
      )
    ).toBe(true);
    await expect(foreign).resolves.toEqual({ nonce: 'nonce-2', action: 'cancel' });
  });
});

import { consoleFixture } from './helpers/console-plugins.js';
import { managementCookie } from './helpers/account-world.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { Context } from '@keeco/cordis';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { configSchema, loadConfig } from '@keeco/config';
import { composeExecutionWorker } from '@keeco/execution-plane';
import { createPool } from '@keeco/storage';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { loopbackPeer } from './fixtures/mcp-installed/helpers.js';
import { cordisOfficeMount } from './helpers/cordis-office-mount.js';
import { permissionControl } from './helpers/permission-policy.js';

// Isolated PostgreSQL integration: the independent
// worker mirrors the installed-MCP owner's live catalog into its OWN harness
// generation through the disposable registration surface
// (ExecutionWorkerOptions.registerCapabilityTools), so approved MCP tools are
// model-visible on the process that actually dispatches runs — while their
// native execute stays sealed-dispatch-only. Cross-process revocation lands
// as a durable `releasing` fence immediately and the worker's advertisement
// converges away within its lease window: no duplicate registration, no
// orphaned advertisement, no orphaned connection.

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;
const pluginSchema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const mcpSchema = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
const EMAIL = 'worker-mcp-sync@example.test';
const PASSWORD = 'worker-mcp-sync-pass-123';

const waitFor = async (probe: () => boolean, deadlineMs: number): Promise<void> => {
  const deadline = Date.now() + deadlineMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error('waitFor deadline exceeded');
    await new Promise((resolveTick) => setTimeout(resolveTick, 250));
  }
};

/** Register, import, install, approve and enable one loopback MCP component. */
async function approveAndEnable(
  app: Awaited<ReturnType<typeof buildApp>>,
  peerUrl: string,
  packageKey: string
): Promise<{ installationId: string; expectedRevision: number; tenantId: string }> {
  const registration = await app.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: EMAIL, password: PASSWORD }
  });
  expect(registration.statusCode, registration.body).toBe(201);
  const rawCookie = registration.headers['set-cookie'];
  const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0];
  if (!cookie) throw new Error('Registration did not create a session');
  const team = await app.app.inject({
    method: 'POST',
    url: '/api/v1/team-spaces',
    headers: { cookie },
    payload: { name: 'MCP test organization' }
  });
  expect(team.statusCode, team.body).toBe(201);
  const tenantId = team.json().id as string;
  const headers = {
    cookie: await managementCookie(app.app, cookie, PASSWORD, tenantId),
    'x-keeco-credential-audience': 'management'
  };
  const imported = await app.app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/imports',
    headers,
    payload: {
      idempotencyKey: `${packageKey}-import`,
      files: [
        {
          path: 'plugin.json',
          contentBase64: Buffer.from(
            JSON.stringify({ $schema: pluginSchema, name: packageKey, version: '1.0.0' })
          ).toString('base64')
        },
        {
          path: 'mcp.json',
          contentBase64: Buffer.from(
            JSON.stringify({
              $schema: mcpSchema,
              mcpServers: { remote: { type: 'streamable-http', url: peerUrl } }
            })
          ).toString('base64')
        }
      ]
    }
  });
  expect(imported.statusCode, imported.body).toBe(200);
  const revision = imported.json().revision as { packageId: string; digest: string };
  const installed = await app.app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/installations',
    headers,
    payload: { packageId: revision.packageId, idempotencyKey: `${packageKey}-install` }
  });
  expect(installed.statusCode, installed.body).toBe(200);
  const installation = installed.json() as { id: string; controlVersion: number };
  const approved = await app.app.inject({
    method: 'POST',
    url: '/api/v1/mcp/approvals',
    headers,
    payload: {
      installationId: installation.id,
      componentId: 'mcp:remote',
      packageDigest: revision.digest,
      expectedRevision: null,
      url: peerUrl,
      addresses: ['127.0.0.1'],
      allowPrivateNetwork: true,
      tools: ['echo', 'whoami'],
      headers: {}
    }
  });
  expect(approved.statusCode, approved.body).toBe(201);
  const enabled = await app.app.inject({
    method: 'POST',
    url: `/api/v1/standard-plugins/installations/${installation.id}/enable`,
    headers,
    payload: { expectedControlVersion: installation.controlVersion }
  });
  expect(enabled.statusCode, enabled.body).toBe(200);
  expect(enabled.json().observedState).toBe('active');
  return { installationId: installation.id, expectedRevision: 1, tenantId };
}

/** Compose the worker with the disposable registration surface recorded. */
async function composeRecordingWorker(
  config: ReturnType<typeof configSchema.parse>,
  recorder: { definitions: ToolDefinition[]; registered: string[]; disposed: string[][] }
) {
  return composeExecutionWorker({
    permissionControl,
    context: new Context(),
    config,
    mountOffice: cordisOfficeMount(),
    registerCapabilityTools: (definitions) => {
      recorder.definitions = [...recorder.definitions, ...definitions];
      recorder.registered.push(...definitions.map((definition) => definition.name));
      const names = definitions.map((definition) => definition.name);
      return () => {
        recorder.disposed.push(names);
      };
    }
  });
}

describePg('worker MCP tool sync through registerCapabilityTools (PostgreSQL)', () => {
  it('makes approved MCP tools model-visible on the worker and retracts them on shutdown', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `worker_mcp_sync_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => undefined);
    const artifactDir = mkdtempSync(resolve(tmpdir(), 'keeco-worker-mcp-sync-'));
    const peer = await loopbackPeer();
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    const recorder = {
      definitions: [] as ToolDefinition[],
      registered: [] as string[],
      disposed: [] as string[][]
    };
    try {
      await migrateTestSchema(pool, schema);
      const config = configSchema.parse({
        consolePlugins: (await consoleFixture(artifactDir)).config,
        database,
        artifacts: { directory: artifactDir },
        identity: { cookieName: `test_${schema}` },
        secrets: { masterKey: randomBytes(32).toString('base64') },
        logging: { level: 'silent' }
      });
      app = await buildApp(config);
      const { installationId } = await approveAndEnable(app, peer.url, 'worker-mcp-sync');
      expect(installationId).toBeTruthy();
      await app.app.close();
      app = undefined;
      worker = await composeRecordingWorker(config, recorder);
      await worker.runOnce();

      // The sync started at compose (binding not yet resumed → nothing), then
      // its first poll after the resume registers the approved tools.
      await waitFor(() => recorder.registered.some((name) => name.startsWith('mcp.')), 20_000);
      expect(recorder.registered).toContain('mcp.worker-mcp-sync.mcp:remote.echo');
      expect(recorder.registered).toContain('mcp.worker-mcp-sync.mcp:remote.whoami');
      // Model-visible but sealed-dispatch-only: the native execute refuses —
      // the native dispatch bridge owns the calling-run binding (same rule as
      // B05; refusal code native_run_context_required since the C10 mapping).
      const echo = recorder.definitions.find((definition) => definition.name.endsWith('.echo'));
      if (!echo) throw new Error('echo tool definition was not registered');
      await expect(
        echo.execute({}, {
          name: echo.name,
          callId: 'unbound-call',
          signal: new AbortController().signal
        } as never)
      ).rejects.toThrow(/native_run_context_required/);

      // Shutdown retracts every registration before the owner suspends.
      await worker.close();
      worker = undefined;
      expect(recorder.disposed.flat()).toEqual(expect.arrayContaining(recorder.registered));
      expect(recorder.registered).toContain('tools.load');
      const states = await pool.query<{ state: string }>(
        "SELECT facts->>'state' AS state FROM mcp_installed_bindings"
      );
      expect(states.rows).toEqual([{ state: 'suspended' }]);
      expect(await peer.connections()).toBe(0);
    } finally {
      await worker?.close();
      await app?.app.close();
      await peer.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      rmSync(artifactDir, { recursive: true, force: true });
    }
  }, 180_000);

  it('cross-process revocation fences the binding durably and the worker advertisement converges away', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `worker_mcp_revoke_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => undefined);
    const artifactDir = mkdtempSync(resolve(tmpdir(), 'keeco-worker-mcp-revoke-'));
    const peer = await loopbackPeer();
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    const recorder = {
      definitions: [] as ToolDefinition[],
      registered: [] as string[],
      disposed: [] as string[][]
    };
    try {
      await migrateTestSchema(pool, schema);
      const config = configSchema.parse({
        consolePlugins: (await consoleFixture(artifactDir)).config,
        database,
        artifacts: { directory: artifactDir },
        identity: { cookieName: `test_${schema}` },
        secrets: { masterKey: randomBytes(32).toString('base64') },
        logging: { level: 'silent' }
      });
      app = await buildApp(config);
      const { installationId, expectedRevision, tenantId } = await approveAndEnable(
        app,
        peer.url,
        'worker-mcp-revoke'
      );
      const digest = await pool.query<{ digest: string }>(
        "SELECT facts->>'packageDigest' AS digest FROM mcp_installed_approvals LIMIT 1"
      );
      await app.app.close();
      app = undefined;

      worker = await composeRecordingWorker(config, recorder);
      await worker.runOnce();
      await waitFor(() => recorder.registered.some((name) => name.startsWith('mcp.')), 20_000);
      expect(recorder.disposed).toHaveLength(0);

      // Revocation arrives through a SECOND API process while the worker
      // holds the binding: the durable fence must land immediately even
      // though the revoking owner cannot confirm the worker's IO itself.
      app = await buildApp(config);
      const login = await app.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: EMAIL, password: PASSWORD }
      });
      expect(login.statusCode, login.body).toBe(200);
      const rawCookie = login.headers['set-cookie'];
      const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0];
      if (!cookie) throw new Error('Login did not create a session');
      const revoked = await app.app.inject({
        method: 'POST',
        url: '/api/v1/mcp/approvals/revoke',
        headers: {
          cookie: await managementCookie(app.app, cookie, PASSWORD, tenantId),
          'x-keeco-credential-audience': 'management'
        },
        payload: {
          installationId,
          componentId: 'mcp:remote',
          packageDigest: digest.rows[0]?.digest,
          expectedRevision
        }
      });
      expect(revoked.statusCode, revoked.body).toBe(200);
      expect((revoked.json() as { data: { status: string } }).data.status).toBe('revoked');
      const fenced = await pool.query<{ state: string }>(
        "SELECT facts->>'state' AS state FROM mcp_installed_bindings"
      );
      expect(['releasing', 'released']).toContain(fenced.rows[0]?.state);

      // The worker's own lease self-fence drops the live advertisement, and
      // the sync retracts the registration — bounded by the lease window.
      await waitFor(() => recorder.disposed.flat().length > 0, 60_000);
      expect(recorder.disposed.flat()).toContain('mcp.worker-mcp-revoke.mcp:remote.echo');
      await worker.close();
      worker = undefined;
      expect(await peer.connections()).toBe(0);
    } finally {
      await worker?.close();
      await app?.app.close();
      await peer.close();
      await dropTestSchema(pool, schema);
      await pool.end();
      rmSync(artifactDir, { recursive: true, force: true });
    }
  }, 240_000);
});

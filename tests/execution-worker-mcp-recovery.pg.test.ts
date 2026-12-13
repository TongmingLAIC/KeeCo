import type { ExecutionTarget } from '@keeco/agent-runtime';
import { configSchema, loadConfig } from '@keeco/config';
import type { ExecutionCommand } from '@keeco/contracts';
import { Context } from '@keeco/cordis';
import { composeExecutionWorker } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { standardMcpPluginKey } from '@keeco/protocol-mcp';
import { createPool } from '@keeco/storage';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { loopbackPeer } from './fixtures/mcp-installed/helpers.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { cordisOfficeMount } from './helpers/cordis-office-mount.js';

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;
const pluginSchema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const mcpSchema = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';

describePg('independent worker standard MCP ownership (PostgreSQL)', () => {
  it('recovers a released API-owned component and releases it on worker close', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `worker_mcp_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => undefined);
    const artifactDir = mkdtempSync(resolve(tmpdir(), 'keeco-worker-mcp-'));
    writeFileSync(
      resolve(artifactDir, '.acceptance-owner.json'),
      JSON.stringify({ schema, test: 'execution-worker-mcp-recovery' })
    );
    const peer = await loopbackPeer();
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    const closeFixtures = async () => {
      const stopped = await Promise.allSettled([worker?.close(), app?.app.close(), peer.close()]);
      try {
        await dropTestSchema(pool, schema);
      } finally {
        try {
          await pool.end();
        } finally {
          rmSync(artifactDir, { recursive: true, force: true });
        }
      }
      const failed = stopped.filter((result) => result.status === 'rejected');
      if (failed.length)
        throw new AggregateError(
          failed.map((result) => result.reason),
          'Worker test resource cleanup failed'
        );
    };
    try {
      await migrateTestSchema(pool, schema);
      const config = configSchema.parse({
        database,
        identity: { cookieName: `mcp_${randomBytes(6).toString('hex')}` },
        artifacts: { directory: artifactDir },
        dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
        secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' },
        logging: { level: 'silent' }
      });
      app = await buildApp(config);
      const registration = await app.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: {
          email: 'worker-mcp@example.test',
          password: 'worker-mcp-password-123'
        }
      });
      expect(registration.statusCode, registration.body).toBe(201);
      const rawCookie = registration.headers['set-cookie'];
      const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : rawCookie)?.split(';')[0];
      if (!cookie) throw new Error('Registration did not create a session');
      const headers = { cookie };
      const capabilities = await app.app.inject({
        url: '/api/v1/standard-plugins/capabilities',
        headers
      });
      expect(capabilities.statusCode, capabilities.body).toBe(200);
      expect(capabilities.json()).toEqual({ import: true, catalog: true });
      const packageKey = 'worker-mcp-probe';
      const imported = await app.app.inject({
        method: 'POST',
        url: '/api/v1/standard-plugins/imports',
        headers,
        payload: {
          idempotencyKey: 'worker-mcp-import',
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
                  mcpServers: { remote: { type: 'streamable-http', url: peer.url } }
                })
              ).toString('base64')
            }
          ]
        }
      });
      expect(imported.statusCode, imported.body).toBe(200);
      const revision = imported.json().revision as { packageId: string; digest: string };
      const wrongOwner = await app.app.inject({
        method: 'POST',
        url: '/api/v1/standard-plugins/installations',
        headers,
        payload: {
          packageId: revision.packageId,
          idempotencyKey: 'wrong-owner',
          scopeKind: 'user',
          scopeId: newEntityId()
        }
      });
      expect(wrongOwner.statusCode, wrongOwner.body).toBe(403);
      const installed = await app.app.inject({
        method: 'POST',
        url: '/api/v1/standard-plugins/installations',
        headers,
        payload: { packageId: revision.packageId, idempotencyKey: 'worker-mcp-install' }
      });
      expect(installed.statusCode, installed.body).toBe(200);
      const installation = installed.json() as { id: string; controlVersion: number };
      const detail = await app.app.inject({
        url: `/api/v1/standard-plugins/installations/${installation.id}`,
        headers
      });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().installation.id).toBe(installation.id);
      const other = await app.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'other-person@example.test', password: 'other-person-password-123' }
      });
      expect(other.statusCode).toBe(201);
      const otherCookie = other.headers['set-cookie'];
      const otherHeaders = {
        cookie: (Array.isArray(otherCookie) ? otherCookie[0] : otherCookie)!.split(';')[0]!
      };
      expect(
        (
          await app.app.inject({
            url: `/api/v1/standard-plugins/installations/${installation.id}`,
            headers: otherHeaders
          })
        ).statusCode
      ).toBe(404);
      expect(
        (
          await app.app.inject({
            method: 'POST',
            url: `/api/v1/standard-plugins/installations/${installation.id}/disable`,
            headers: otherHeaders,
            payload: { expectedControlVersion: installation.controlVersion }
          })
        ).statusCode
      ).toBe(404);
      const personalTenant = (
        await pool.query<{ tenant_id: string }>(
          'SELECT tenant_id FROM plugin_installations WHERE id=$1',
          [installation.id]
        )
      ).rows[0]!.tenant_id;
      const approved = await app.app.inject({
        method: 'POST',
        url: '/api/v1/mcp/approvals',
        headers,
        payload: {
          installationId: installation.id,
          componentId: 'mcp:remote',
          packageDigest: revision.digest,
          expectedRevision: null,
          url: peer.url,
          addresses: ['127.0.0.1'],
          allowPrivateNetwork: true,
          tools: ['whoami', 'echo', 'confirm'],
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
      const disabled = await app.app.inject({
        method: 'POST',
        url: `/api/v1/standard-plugins/installations/${installation.id}/disable`,
        headers,
        payload: { expectedControlVersion: enabled.json().controlVersion }
      });
      expect(disabled.statusCode, disabled.body).toBe(200);
      const reenabled = await app.app.inject({
        method: 'POST',
        url: `/api/v1/standard-plugins/installations/${installation.id}/enable`,
        headers,
        payload: { expectedControlVersion: disabled.json().controlVersion }
      });
      expect(reenabled.statusCode, reenabled.body).toBe(200);
      await expect(
        pool.query(
          "UPDATE mcp_installed_bindings SET facts=jsonb_set(facts, '{ownerLeaseUntil}', to_jsonb('not-a-lease'::text))"
        )
      ).rejects.toThrow(/mcp_installed_binding_owner_lease/);

      await app.app.close();
      app = undefined;
      worker = await composeExecutionWorker({
        context: new Context(),
        config,
        mountOffice: cordisOfficeMount()
      });
      await worker.runOnce();

      // Inspect the real service's assembled target: it is the same target
      // admission and dispatch use, not a separate test-only capability list.
      const targets = (worker.service as unknown as { targets: ExecutionTarget[] }).targets;
      const capability = `plugin.${standardMcpPluginKey(packageKey, 'mcp:remote')}`;
      expect(targets.some((target) => target.canExecute(capability))).toBe(true);
      const described = targets
        .find((target) => target.canExecute(capability))
        ?.describeCapability(capability);
      expect(described).toMatchObject({ id: capability, sideEffect: 'external-unknown' });
      expect(peer.lists).toBeGreaterThanOrEqual(2);
      // A separate API instance answers the actual worker owner's SDK call.
      // Its owner must not steal the worker's live lease to offer this form.
      app = await buildApp(config);
      const me = await app.app.inject({ url: '/api/v1/me', headers });
      expect(me.statusCode, me.body).toBe(200);
      const userId = me.json().id;
      const liveCatalog = await app.app.inject({ url: '/api/v1/session-plugins', headers });
      expect(liveCatalog.statusCode, liveCatalog.body).toBe(200);
      const choice = liveCatalog
        .json()
        .items.find(
          (item: { installationHandle?: string }) => item.installationHandle === installation.id
        );
      expect(choice?.selection).toMatchObject({
        installationId: installation.id,
        operations: expect.arrayContaining(['mcp:remote#echo'])
      });
      const composition = await app.app.inject({
        method: 'POST',
        url: '/api/v1/session-plugins/compose',
        headers,
        payload: { plugins: [choice.selection] }
      });
      expect(composition.statusCode, composition.body).toBe(200);
      const target = targets.find((target) => target.canExecute(capability))!;
      const callId = newEntityId(),
        attemptId = newEntityId(),
        runId = newEntityId();
      const approval = (
        await pool.query<{ id: string }>(
          "SELECT id FROM mcp_installed_approvals WHERE facts->>'installationId'=$1",
          [installation.id]
        )
      ).rows[0]!;
      const invocation = {
        runId,
        callId,
        attemptId,
        generation: 1,
        bindingDigest: revision.digest,
        principal: {
          tenantId: personalTenant,
          workspaceId: config.runtime.workspaceId,
          subjectId: userId,
          subjectKind: 'user',
          source: 'http-session'
        },
        modelIdentifier: null,
        modelCatalogId: null,
        modelSemanticDigest: null,
        agentReleaseId: null,
        tool: {
          capability,
          capabilityVersion: described!.version,
          operations: ['confirm'],
          plugin: {
            installationId: installation.id,
            installationControlVersion: reenabled.json().controlVersion,
            packageKey,
            packageVersion: '1.0.0',
            packageDigest: revision.digest,
            provider: {
              kind: 'package',
              protocol: 'mcp',
              providerRevisionId: approval.id,
              providerRevisionDigest: revision.digest,
              definitionRevisionDigest: revision.digest,
              interfaceSchemaDigest: revision.digest,
              policyDigest: revision.digest,
              sourceId: installation.id,
              sourceRevisionId: 'mcp:remote',
              sourceRevisionDigest: revision.digest
            }
          }
        }
      };
      const command: ExecutionCommand = {
        callId,
        attemptId,
        leaseGeneration: 1,
        capabilityId: capability,
        capabilityVersion: described!.version,
        idempotencyKey: callId,
        deadlineMs: 10000,
        authorization: {
          tenantId: personalTenant,
          workspaceId: config.runtime.workspaceId,
          subject: userId,
          grants: []
        },
        target: { id: target.id, kind: 'local-trusted' },
        input: { operation: 'confirm', arguments: {}, invocation }
      };
      const executing = target.execute(command);
      let requestId: string | undefined;
      await expect
        .poll(
          async () => {
            const response = await app!.app.inject({ url: '/api/v1/mcp/input-requests', headers });
            expect(response.statusCode, response.body).toBe(200);
            requestId = response.json().data[0]?.requestId;
            return requestId;
          },
          { timeout: 5000 }
        )
        .toBeTruthy();
      await app.app.close();
      app = await buildApp(config);
      const persistedRequest = await app.app.inject({ url: '/api/v1/mcp/input-requests', headers });
      expect(persistedRequest.json().data[0]?.requestId).toBe(requestId);
      const answered = await app.app.inject({
        method: 'POST',
        url: '/api/v1/mcp/input-requests/decide',
        headers,
        payload: { requestId, action: 'accept', content: { answer: 'yes' } }
      });
      expect(answered.statusCode, answered.body).toBe(200);
      const outcome = await executing;
      expect(outcome.outcome, JSON.stringify(outcome)).toBe('succeeded');
      expect(JSON.stringify(outcome.output)).toContain('yes');
      expect(peer.calls.filter((call) => call.name === 'confirm')).toHaveLength(2);
      expect((await pool.query('SELECT id FROM mcp_input_decisions')).rows).toHaveLength(0);
      // An account linked to an organization keeps a private plugin catalog.
      // Its credential cannot enable the other owner's installation.
      const otherTenant = other.json().tenantId;
      await pool.query("UPDATE identity_tenants SET kind='organization' WHERE id=$1", [
        otherTenant
      ]);
      const privateCatalog = await app.app.inject({
        url: '/api/v1/standard-plugins/capabilities',
        headers: otherHeaders
      });
      expect(privateCatalog.statusCode, privateCatalog.body).toBe(200);
      const partition = (
        await pool.query<{ partition_id: string }>(
          'SELECT partition_id FROM plugin_account_partitions WHERE account_id=$1',
          [other.json().accountId]
        )
      ).rows[0]?.partition_id;
      expect(partition).toBeTruthy();
      expect([personalTenant, otherTenant]).not.toContain(partition);
      expect(
        (
          await app.app.inject({
            method: 'POST',
            url: `/api/v1/standard-plugins/installations/${installation.id}/enable`,
            headers: otherHeaders,
            payload: { expectedControlVersion: installation.controlVersion }
          })
        ).statusCode
      ).toBe(404);
      await pool.query("UPDATE identity_tenants SET kind='personal' WHERE id=$1", [otherTenant]);
      await app.app.close();
      app = undefined;

      const closingCall = newEntityId(),
        closingAttempt = newEntityId();
      const duringShutdown = target.execute({
        ...command,
        callId: closingCall,
        attemptId: closingAttempt,
        idempotencyKey: closingCall,
        input: {
          ...command.input,
          invocation: {
            ...invocation,
            runId: newEntityId(),
            callId: closingCall,
            attemptId: closingAttempt
          }
        }
      });
      await expect
        .poll(async () => (await pool.query('SELECT id FROM mcp_input_decisions')).rows.length, {
          timeout: 5000
        })
        .toBe(1);
      await worker.close();
      expect((await duringShutdown).outcome).not.toBe('succeeded');
      expect((await pool.query('SELECT id FROM mcp_input_decisions')).rows).toHaveLength(0);
      expect(peer.calls.filter((call) => call.name === 'confirm')).toHaveLength(3);
      worker = undefined;
      const states = await pool.query<{ state: string }>(
        "SELECT facts->>'state' AS state FROM mcp_installed_bindings"
      );
      expect(states.rows.map((row) => row.state).sort()).toEqual(['released', 'suspended']);
      expect(await peer.connections()).toBe(0);
    } finally {
      await closeFixtures();
    }
  }, 120_000);
});

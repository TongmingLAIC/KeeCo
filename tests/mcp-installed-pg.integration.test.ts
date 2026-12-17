import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { ArtifactService, InMemoryBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { pgPluginPlatformStore } from '@keeco/plugin-platform';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { InstalledMcpOwner, SqlInstalledMcpStore, SqlMcpIntentStore } from '@keeco/protocol-mcp';
import {
  COMPONENT_ID,
  OPERATOR_SECRET,
  activate,
  actor,
  contextOf,
  harness,
  invocationFor,
  loopbackPeer,
  principal,
  type Harness,
  type LoopbackPeer
} from './fixtures/mcp-installed/helpers.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';

const describePg = existsSync(testDatabaseConfigPath) ? describe : describe.skip;
const code = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return 'fulfilled';
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).message;
  }
};

describePg(
  'installed MCP owner on PostgreSQL: candidate DDL, restart resume, durable fences',
  () => {
    let pool: Pool;
    let schema: string;
    let peer: LoopbackPeer;
    const blobs = new InMemoryBlobStore();
    // One master key for every simulated process, as the configured SecretsBox is in production.
    const secrets = new SecretsBox({ masterKey: generateMasterKey() });
    const pgHarness = (): Harness =>
      harness({
        limits: { timeoutMs: 2_000 },
        platformStore: pgPluginPlatformStore(pool),
        installedStore: new SqlInstalledMcpStore(postgresEngine(pool, { detached: true })),
        intents: new SqlMcpIntentStore(postgresEngine(pool, { detached: true })),
        secrets,
        artifacts: new ArtifactService(
          new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
          blobs
        )
      });
    const facts = async (table: string) =>
      (
        await pool.query<{ facts: Record<string, unknown> }>(
          `SELECT facts FROM ${table} ORDER BY id`
        )
      ).rows.map((row) => row.facts);
    beforeAll(async () => {
      const config = await loadConfig(testDatabaseConfigPath);
      if (!config.database) throw new Error('Explicit database configuration required');
      schema = `p25d_mcpi_${randomBytes(8).toString('hex')}`;
      const database = boundedTestDatabase(config.database, schema);
      pool = createPool({ ...database, maxConnections: 8 }, () => undefined);
      await migrateTestSchema(pool, schema);
      peer = await loopbackPeer();
    });
    afterAll(async () => {
      try {
        await peer?.close();
        if (pool) await dropTestSchema(pool, schema);
      } finally {
        await pool?.end();
      }
    });

    it('activates, calls and persists sealed approvals, bindings and intents in the private schema only', async () => {
      const h = pgHarness();
      const { revision, row } = await activate(h, peer);
      expect(row.observedState).toBe('active');
      const outcome = await h.owner.call(invocationFor(row, revision), COMPONENT_ID, 'whoami', {});
      expect(outcome.record.state).toBe('succeeded');
      expect((await pool.query('SELECT current_schema() AS schema')).rows[0].schema).toBe(schema);
      const approvals = await facts('mcp_installed_approvals');
      const bindings = await facts('mcp_installed_bindings');
      const intents = await facts('mcp_intents');
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({ profile: 'auto' });
      expect(bindings).toHaveLength(1);
      expect(bindings[0]).toMatchObject({ connectionInfo: { protocolVersion: '2026-07-28' } });
      expect(bindings[0]).toMatchObject({ state: 'ready', tenantId: actor.tenantId });
      expect(intents).toHaveLength(1);
      // The operator secret exists only as SecretsBox ciphertext; no persisted fact carries plaintext.
      expect(JSON.stringify([approvals, bindings, intents])).not.toContain(OPERATOR_SECRET);
      expect((approvals[0] as { sealedHeaders: string }).sealedHeaders.length).toBeGreaterThan(0);
      // Another tenant's transaction sees nothing of this tenant.
      const other = await h.installedStore.transact('tenant-other', (state) => ({
        approvals: state.approvals.length,
        bindings: state.bindings.length
      }));
      expect(other).toEqual({ approvals: 0, bindings: 0 });
      await h.owner.close();
    });

    it('candidate DDL refuses rows whose facts disagree with identity, tenant, state or sealed material', async () => {
      const [approval] = await facts('mcp_installed_approvals');
      const [binding] = await facts('mcp_installed_bindings');
      await expect(
        pool.query("INSERT INTO mcp_installed_approvals(id,tenant_id,facts) VALUES ('x',$1,'{}')", [
          actor.tenantId
        ])
      ).rejects.toThrow();
      await expect(
        pool.query(
          'INSERT INTO mcp_installed_approvals(id,tenant_id,facts) VALUES ($1,$2,$3::jsonb)',
          [
            'mcpa_other',
            actor.tenantId,
            JSON.stringify({ ...approval, id: 'mcpa_other', tenantId: 'tenant-other' })
          ]
        )
      ).rejects.toThrow();
      await expect(
        pool.query('UPDATE mcp_installed_approvals SET facts = facts || \'{"status":"revoked"}\'')
      ).rejects.toThrow(); // revoked rows may not keep sealed headers
      await expect(
        pool.query('UPDATE mcp_installed_bindings SET facts = facts || \'{"state":"executable"}\'')
      ).rejects.toThrow();
      await expect(
        pool.query("UPDATE mcp_installed_bindings SET facts = facts - 'approvalId'")
      ).rejects.toThrow();
      await expect(
        pool.query(
          'INSERT INTO mcp_installed_bindings(id,tenant_id,facts) VALUES ($1,$2,$3::jsonb)',
          ['mcpbind_dup', actor.tenantId, JSON.stringify({ ...binding, id: 'mcpbind_dup' })]
        )
      ).rejects.toThrow(); // one binding per acquisition key
      // The store's own write loop refuses a row that tries to leave its tenant (rolled back).
      const store = new SqlInstalledMcpStore(postgresEngine(pool, { detached: true }));
      await expect(
        store.transact(actor.tenantId, (state) => {
          state.bindings[0]!.tenantId = 'tenant-other';
        })
      ).rejects.toThrow(/left its tenant/);
      expect((await facts('mcp_installed_bindings'))[0]).toEqual(binding);
    });

    it('suspends on close, resumes in a new process, and keeps a foreign live owner fenced', async () => {
      // Process A adopts what the first test's owner suspended, serves one call, then shuts down.
      const a = pgHarness();
      const [stored] = await facts('mcp_installed_bindings');
      const installationId = (stored as { context: { installationId: string } }).context
        .installationId;
      const resumedA = await a.owner.resumeSuspended();
      expect(resumedA).toEqual({ resumed: [stored!['id']], failed: [] });
      const snapshot = await a.service.inspect(actor, installationId);
      const row = snapshot.installation;
      const revision = snapshot.revision;
      expect(row.observedState).toBe('active');
      expect(
        (
          await a.owner.call(
            invocationFor(row, revision, { callId: 'pg-a' }),
            COMPONENT_ID,
            'echo',
            { value: 'a' }
          )
        ).record.state
      ).toBe('succeeded');
      await a.owner.close();
      expect(await a.installedStore.listRecoverable(new Date().toISOString())).toEqual([
        { tenantId: actor.tenantId, id: stored!['id'] }
      ]);
      expect(await peer.connections()).toBe(0);
      const b = pgHarness();
      const resumed = await b.owner.resumeSuspended();
      expect(resumed.failed).toEqual([]);
      expect(resumed.resumed).toHaveLength(1);
      const outcome = await b.owner.call(
        invocationFor(row, revision, { callId: 'pg-after-restart' }),
        COMPONENT_ID,
        'echo',
        { value: 'again' }
      );
      expect(outcome.record.state).toBe('succeeded');
      expect(await b.installedStore.listRecoverable(new Date().toISOString())).toEqual([]);
      // A third process cannot adopt what B still owns; a new runtime observes the persisted send
      // facts without resending.
      const c = pgHarness();
      expect((await c.owner.resumeSuspended()).resumed).toEqual([]);
      expect(
        await code(c.owner.call(invocationFor(row, revision), COMPONENT_ID, 'echo', { value: 'x' }))
      ).toBe('owner_unconfirmed');
      const before = peer.calls.length;
      const replay = await b.owner.call(
        invocationFor(row, revision, { callId: 'pg-after-restart' }),
        COMPONENT_ID,
        'echo',
        { value: 'again' }
      );
      expect(replay.replay).toBe(true);
      expect(peer.calls.length).toBe(before);
      // Durable revoke tombstones the key; a brand-new owner over a brand-new store is fenced.
      const ctx = await contextOf(b, row);
      const revoked = await b.service.revoke(actor, row.id, row.controlVersion, 'pg operator');
      expect(revoked.observedState).toBe('tombstoned');
      const fresh = new InstalledMcpOwner({
        store: new SqlInstalledMcpStore(postgresEngine(pool, { detached: true })),
        platform: b.service,
        artifacts: b.artifacts,
        policy: { activationPrincipal: async () => principal, authorize: async () => true },
        secrets: b.secrets,
        intents: new SqlMcpIntentStore(postgresEngine(pool, { detached: true }))
      });
      expect(await code(fresh.acquire(ctx))).toBe('binding_revoked');
      expect(
        (await facts('mcp_installed_bindings')).map((b) => (b as { state: string }).state).sort()
      ).toEqual(['released']);
      await b.owner.close();
      await c.owner.close();
      await fresh.close();
      // The owner never closes the borrowed pool.
      expect((await pool.query('SELECT 1 AS one')).rows[0].one).toBe(1);
    });
  }
);

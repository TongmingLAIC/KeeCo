import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { describe, expect, it } from 'vitest';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

// WRITTEN, NOT RUN (未运行) — B06/V89 static PostgreSQL suite for migration
// 0158 (`mcp_installed_approval_transport`): a stdio approval row carries the
// operator-approved executable identity and EMPTY endpoint material; every
// malformed transport fact is refused by the database itself, and pre-0158
// HTTP rows (no `transport` key) are untouched by the constraint.

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

/** A minimal valid HTTP approval facts object (the pre-0158 row shape). */
const httpFacts = {
  id: 'mcpa_http',
  tenantId: 'tenant-stdio',
  revision: 1,
  principal: {
    tenantId: 'tenant-stdio',
    workspaceId: 'workspace',
    subjectId: 'operator',
    subjectKind: 'user'
  },
  installationId: 'install',
  componentId: 'mcp:remote',
  packageDigest: 'sha256:http',
  configDigest: 'sha256:cfg',
  artifactId: 'art',
  artifactDigest: 'sha256:art',
  artifactBytes: 10,
  url: 'https://mcp.example.test/mcp',
  addresses: ['127.0.0.1'],
  allowPrivateNetwork: false,
  profile: '2026-07-28',
  tools: ['echo'],
  sealedHeaders: 'ciphertext',
  status: 'approved',
  createdAt: '2026-09-28T00:00:00.000Z',
  updatedAt: '2026-09-28T00:00:00.000Z'
};

/** The same row as a stdio approval: empty endpoint material + transport identity. */
const stdioFacts = (transport: unknown, url = '', allowPrivateNetwork = false) => ({
  ...httpFacts,
  id: 'mcpa_stdio',
  url,
  addresses: [],
  allowPrivateNetwork,
  ...(transport === undefined ? {} : { transport })
});

const insert = async (
  pool: Awaited<ReturnType<typeof createPool>>,
  facts: Record<string, unknown>
): Promise<void> => {
  await pool.query(
    'INSERT INTO mcp_installed_approvals (id, tenant_id, facts) VALUES ($1, $2, $3)',
    [facts['id'], facts['tenantId'], JSON.stringify(facts)]
  );
};

describePg('migration 0158: mcp_installed_approval_transport (PostgreSQL)', () => {
  it('accepts stdio transport facts with empty endpoint material and leaves HTTP rows untouched', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `mcp_stdio_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...loaded.database, schema }, () => undefined);
    try {
      await migrateTestSchema(pool, schema);
      await pool.query("INSERT INTO mcp_installed_tenants (tenant_id) VALUES ('tenant-stdio')");
      // A pre-0158 HTTP row (no transport key) — the constraint's first arm.
      await insert(pool, { ...httpFacts });
      // A well-formed stdio row: identity present, endpoint fields empty.
      await insert(
        pool,
        stdioFacts({ kind: 'stdio', executableId: 'mcp-fixture', isolationProfile: 'default' })
      );
      const rows = await pool.query<{ id: string; transport: unknown }>(
        "SELECT id, facts->'transport' AS transport FROM mcp_installed_approvals ORDER BY id"
      );
      expect(rows.rows.map((row) => row.id)).toEqual(['mcpa_http', 'mcpa_stdio']);
      expect(rows.rows[0]?.transport).toBeNull();
      expect(rows.rows[1]?.transport).toMatchObject({
        kind: 'stdio',
        executableId: 'mcp-fixture'
      });
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });

  it('refuses malformed stdio transport facts at the database boundary', async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    const schema = `mcp_stdio_bad_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...loaded.database, schema }, () => undefined);
    try {
      await migrateTestSchema(pool, schema);
      await pool.query("INSERT INTO mcp_installed_tenants (tenant_id) VALUES ('tenant-stdio')");
      // transport kind must be stdio
      await expect(
        insert(pool, stdioFacts({ kind: 'sse', executableId: 'x', isolationProfile: 'y' }))
      ).rejects.toThrow(/mcp_installed_approval_transport/);
      // executableId/isolationProfile must be non-empty bounded strings
      await expect(
        insert(pool, stdioFacts({ kind: 'stdio', executableId: '', isolationProfile: 'y' }))
      ).rejects.toThrow(/mcp_installed_approval_transport/);
      await expect(
        insert(pool, stdioFacts({ kind: 'stdio', executableId: 'x', isolationProfile: '' }))
      ).rejects.toThrow(/mcp_installed_approval_transport/);
      // a stdio row must not carry endpoint material
      await expect(
        insert(
          pool,
          stdioFacts(
            { kind: 'stdio', executableId: 'x', isolationProfile: 'y' },
            'https://mcp.example.test/mcp'
          )
        )
      ).rejects.toThrow(/mcp_installed_approval_transport/);
      await expect(
        insert(
          pool,
          stdioFacts({ kind: 'stdio', executableId: 'x', isolationProfile: 'y' }, '', true)
        )
      ).rejects.toThrow(/mcp_installed_approval_transport/);
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
});

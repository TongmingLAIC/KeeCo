import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { OrgSyncService } from '@keeco/identity';
import { orgSnapshotLoader } from '../apps/api/src/org-sync-source.js';
import { orgSyncSourceAuthority } from '../apps/api/src/org-sync-source-authority.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;
const cases = (['enterprise', 'platform-host'] as const).flatMap((source) =>
  (['mismatch', 'scope-refused', 'tenant-missing', 'matched'] as const).map((result) => ({
    source,
    result
  }))
);

test.each(cases)(
  '$source preview preserves its real tenant binding: $result',
  async ({ source, result }) => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('isolated database required');
    const schema = `org_source_${randomBytes(6).toString('hex')}`;
    const pool = createPool(
      { ...boundedTestDatabase(config.database, schema), maxConnections: 1 },
      () => {}
    );
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      // Minimal original table shapes needed by loader + preview, not migration acceptance.
      for (const ddl of [
        "CREATE TABLE identity_tenants (id UUID PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active')",
        'CREATE TABLE enterprise_auth_settings (tenant_id UUID NOT NULL, provider TEXT NOT NULL, enabled BOOLEAN NOT NULL, client_id TEXT NOT NULL, client_secret_sealed TEXT NOT NULL, corp_id TEXT NOT NULL)',
        'CREATE TABLE platform_login_hosts (id UUID PRIMARY KEY, hostname TEXT NOT NULL, feishu_enabled BOOLEAN NOT NULL)',
        'CREATE TABLE platform_oauth_settings (host_id UUID NOT NULL, provider TEXT NOT NULL, enabled BOOLEAN NOT NULL, client_id TEXT NOT NULL, client_secret_sealed TEXT NOT NULL)',
        'CREATE TABLE org_sync_snapshots (tenant_id UUID NOT NULL, digest TEXT NOT NULL, provider TEXT NOT NULL, snapshot JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id,digest))',
        'CREATE TABLE teams (id UUID PRIMARY KEY, tenant_id UUID NOT NULL, name TEXT NOT NULL, parent_team_id UUID, deleted BOOLEAN NOT NULL DEFAULT FALSE)',
        'CREATE TABLE org_sync_teams (tenant_id UUID NOT NULL, provider TEXT NOT NULL, external_id TEXT NOT NULL, team_id UUID NOT NULL)',
        'CREATE TABLE identity_users (id UUID PRIMARY KEY, tenant_id UUID NOT NULL, email TEXT NOT NULL)',
        'CREATE TABLE org_sync_users (tenant_id UUID NOT NULL, provider TEXT NOT NULL, external_id TEXT NOT NULL, user_id UUID NOT NULL)',
        'CREATE TABLE org_sync_memberships (tenant_id UUID NOT NULL, provider TEXT NOT NULL, team_id UUID NOT NULL, user_id UUID NOT NULL, PRIMARY KEY(tenant_id,provider,team_id,user_id))'
      ])
        await pool.query(ddl);
      const tenantId = newEntityId(),
        actorId = newEntityId(),
        targetTeamId = newEntityId(),
        hostId = newEntityId();
      const box = new SecretsBox({ masterKey: generateMasterKey() });
      const sealed = box.encrypt(
        'isolated-secret',
        new TextEncoder().encode(
          source === 'enterprise' ? 'enterprise-auth-secret' : 'platform-oauth-secret'
        )
      );
      await pool.query('INSERT INTO identity_tenants(id,kind,name) VALUES ($1,$2,$3)', [
        tenantId,
        'organization',
        'Bound enterprise'
      ]);
      await pool.query('INSERT INTO teams (id,tenant_id,name) VALUES ($1,$2,$3)', [
        targetTeamId,
        tenantId,
        'Target'
      ]);
      await pool.query('INSERT INTO enterprise_auth_settings VALUES ($1,$2,TRUE,$3,$4,$5)', [
        tenantId,
        'feishu',
        source === 'enterprise' ? 'cli_bound' : '',
        source === 'enterprise' ? sealed : '',
        'corp-bound'
      ]);
      await pool.query('INSERT INTO platform_login_hosts VALUES ($1,$2,TRUE)', [
        hostId,
        'login.example.test'
      ]);
      await pool.query('INSERT INTO platform_oauth_settings VALUES ($1,$2,TRUE,$3,$4)', [
        hostId,
        'feishu',
        'cli_bound',
        sealed
      ]);
      const snapshot = {
        externalOrgId: 'corp-bound',
        departments: [
          { id: '0', name: 'Bound enterprise', parentId: null, representsOrganization: true },
          { id: 'dept-engineering', name: 'Engineering', parentId: '0' }
        ],
        users: []
      };
      const input = {
        tenantId,
        actorId,
        targetTeamId,
        provider: 'feishu' as const,
        strategy: 'replace' as const,
        idempotencyKey: 'isolated-preview',
        loginHostname: 'login.example.test'
      };
      const pendingDigest = createHash('sha256')
        .update(
          JSON.stringify({
            provider: input.provider,
            loginHostname: input.loginHostname,
            targetTeamId,
            strategy: input.strategy,
            snapshot
          })
        )
        .digest('hex');
      const pending = {
        ...snapshot,
        loginHostname: input.loginHostname,
        targetTeamId,
        strategy: input.strategy
      };
      await pool.query(
        "INSERT INTO org_sync_snapshots VALUES ($1,$2,$3,$4,now()-interval '5 minutes')",
        [tenantId, pendingDigest, 'feishu', JSON.stringify(pending)]
      );
      const stored = () =>
        pool.query(
          "SELECT tenant_id,digest,provider,encode(convert_to(snapshot::text,'UTF8'),'hex') AS snapshot_bytes,created_at::text FROM org_sync_snapshots ORDER BY digest"
        );
      const before = (await stored()).rows;
      const requests: Request[] = [];
      vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        const path = new URL(request.url).pathname;
        expect(new URL(request.url).origin).toBe('https://open.feishu.cn');
        if (path === '/open-apis/auth/v3/tenant_access_token/internal') {
          expect(await request.json()).toEqual({
            app_id: 'cli_bound',
            app_secret: 'isolated-secret'
          });
          return Response.json({ code: 0, tenant_access_token: 'isolated-token' });
        }
        expect(request.headers.get('authorization')).toBe('Bearer isolated-token');
        if (path === '/open-apis/tenant/v2/tenant/query') {
          if (result === 'scope-refused')
            return Response.json({ code: 99991672, msg: 'PRIVATE_PERMISSION' });
          if (result === 'tenant-missing') return Response.json({ code: 0, data: {} });
          return Response.json({
            code: 0,
            data: {
              tenant: {
                tenant_key: result === 'mismatch' ? 'corp-other' : 'corp-bound',
                display_id: 'not-a-tenant-key'
              }
            }
          });
        }
        if (path === '/open-apis/contact/v3/departments/0/children')
          return Response.json({
            code: 0,
            data: {
              has_more: false,
              items: [
                {
                  open_department_id: 'dept-engineering',
                  name: 'Engineering',
                  parent_department_id: '0'
                }
              ]
            }
          });
        if (path === '/open-apis/contact/v3/users/find_by_department')
          return Response.json({ code: 0, data: { has_more: false, items: [] } });
        throw new Error('unexpected protocol URL');
      });
      const service = new OrgSyncService(
        pool,
        orgSnapshotLoader(pool, box),
        orgSyncSourceAuthority
      );
      if (result !== 'matched') {
        await expect(service.preview(input)).rejects.toMatchObject({
          code: result === 'mismatch' ? 'org_tenant_mismatch' : 'org_tenant_unverified'
        });
        expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
          '/open-apis/auth/v3/tenant_access_token/internal',
          '/open-apis/tenant/v2/tenant/query'
        ]);
        expect((await stored()).rows).toEqual(before);
      } else {
        // Remove the seeded preview to verify that the real service writes a new row.
        await pool.query('DELETE FROM org_sync_snapshots');
        const preview = await service.preview(input);
        expect(preview).toMatchObject({
          externalOrgId: 'corp-bound',
          snapshotDigest: expect.any(String),
          mode: 'dry_run',
          summary: { departmentsCreated: 1, departmentsUpdated: 1, usersCreated: 0 }
        });
        const saved = await pool.query(
          'SELECT tenant_id,provider,snapshot,digest FROM org_sync_snapshots'
        );
        const proof = saved.rows[0]?.snapshot.sourceProof;
        expect(proof).toMatchObject({
          version: 'keeco-org-source-v1',
          authority: 'keeco-enterprise-directory-v1',
          tenantId,
          provider: 'feishu',
          externalOrgId: 'corp-bound'
        });
        expect(saved.rows).toEqual([
          {
            tenant_id: tenantId,
            provider: 'feishu',
            snapshot: {
              ...pending,
              sourceProof: proof,
              replacementPlan: { version: 1, entries: [] }
            },
            digest: preview.snapshotDigest
          }
        ]);
        expect(preview.snapshotDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(preview.snapshotDigest).not.toBe(pendingDigest);
        expect(requests).toHaveLength(5);
      }
    } finally {
      vi.unstubAllGlobals();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  20_000
);

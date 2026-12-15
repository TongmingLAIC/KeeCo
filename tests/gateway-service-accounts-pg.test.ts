import { HistoricalIdentityStore } from './helpers/historical-identity-store.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { migrateBaselineBefore, migrationFile } from './helpers/migration-baseline.js';
import {
  IdentityAuthorizationService,
  SqlIdentityAuditWriter,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  SqlServiceAccountStore,
  ServiceAccountService,
  type AuthorizationActor
} from '@keeco/identity';
import {
  CURRENT_HASH_SCHEME,
  GatewayKeyError,
  GatewayKeyService,
  GovernedGatewayKeyService,
  SqlGatewayApiKeyStore,
  SqlGatewayKeyAuditWriter,
  SqlGatewayKeyTransactor,
  SqlGovernedKeyStore,
  hashGatewayToken,
  legacyHmacB64,
  legacySha256Hex,
  type GatewayApiKeyRecord
} from '@keeco/model-gateway';
import { createIdentityPermissionPort } from '../apps/api/src/identity-authorization.js';

/**
 * P01c PostgreSQL rehearsal — WRITTEN by the coding session, EXECUTED ONLY
 * BY ROOT against an exclusive test database. Coding sessions never run
 * this file: it is skipped unless .local/test-database.yaml exists, and
 * that file only root provides.
 *
 * Order of proof: real migrations/ baseline → P01b-schema.sql (candidate,
 * applied exactly once — it is not idempotent) → P01c-schema.sql (candidate,
 * unnumbered). Then the real PG stacks: SqlServiceAccountStore over the
 * owner-joined SQL, SqlGovernedKeyStore/SqlGatewayKeyTransactor over the
 * governed writer SQL, SqlGatewayApiKeyStore over the multi-scheme lookup,
 * with identity_audit_log as the one audit table. Everything lives in a
 * throwaway p01c_<hex> schema dropped afterwards.
 */

const DATABASE = resolve('.local/test-database.yaml');
const describePg = existsSync(DATABASE) ? describe : describe.skip;

const TENANT = 't-p01c';
const FIXED_NOW = new Date('2026-09-19T00:00:00Z');
const LATER = new Date('2026-09-19T12:00:00Z');
const MANAGER: AuthorizationActor = { userId: 'manager', tenantId: TENANT };
const PEPPER = randomBytes(32);

interface World {
  pool: Pool;
  accounts: ServiceAccountService;
  accountStore: SqlServiceAccountStore;
  keys: GatewayKeyService;
  governedStore: SqlGovernedKeyStore;
  governed: GovernedGatewayKeyService;
}

function isAccountActiveReader(store: SqlServiceAccountStore) {
  return {
    isAccountActive: async (tenantId: string, serviceAccountId: string) =>
      (await store.get(tenantId, serviceAccountId))?.status === 'active'
  };
}

describePg('P01c PostgreSQL service-account rehearsal', () => {
  let schemaName = '';
  let admin: Pool | null = null;
  let world: World | null = null;

  beforeAll(async () => {
    const fileConfig = await loadConfig(DATABASE);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    schemaName = `p01c_${randomBytes(5).toString('hex')}`;
    const scoped: DatabaseConfig = {
      ...fileConfig.database,
      schema: schemaName,
      maxConnections: 8
    };
    admin = createPool({ ...scoped, maxConnections: 2 }, () => {});
    try {
      // Root promoted both candidates to migrations/0040 + 0041 (round 19);
      // the rehearsal still starts from the pre-promotion baseline 0001..0039.
      await migrateBaselineBefore(admin, '0040', schemaName);
      const pool = createPool(scoped, () => {});

      await pool.query(`INSERT INTO identity_tenants (id, name) VALUES ('${TENANT}', 'P01c Co')`);
      // Legacy world (before 0040): only the reviewed narrow mode may write
      // projection-only users; a strict store fails loudly on 42P01.
      const legacyUsers = new HistoricalIdentityStore(pool, { preMigrationProjectionWrites: true });
      const users = new HistoricalIdentityStore(pool);
      for (const [id, roles] of [
        ['manager', ['api_admin']],
        ['plain', ['member']],
        ['suspended-owner', ['member']]
      ] as const) {
        await legacyUsers.createUser({
          id,
          tenantId: TENANT,
          email: `${id}@p01c.example`,
          displayName: id,
          roles: [...roles],
          passwordHash: 'test-hash'
        });
      }
      await pool.query(
        `UPDATE identity_users SET status = 'suspended' WHERE id = 'suspended-owner'`
      );

      // Candidates in order, exactly like the integrator will apply them.
      const client = await admin.connect();
      try {
        await client.query(`SET search_path TO "${schemaName}"`);
        await client.query(await readFile(await migrationFile('0040'), 'utf8'));
        await client.query(await readFile(await migrationFile('0041'), 'utf8'));
        // The current store reads the JSON scope lists 0730 projects.
        await client.query(await readFile(await migrationFile('0730'), 'utf8'));
        // Match the forward-compatible ID constraint used by current writers.
        await client.query(`
          ALTER TABLE identity_service_accounts DROP CONSTRAINT identity_service_accounts_id_check;
          ALTER TABLE identity_service_accounts ADD CONSTRAINT identity_service_accounts_id_check
            CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
              OR id ~ '^[A-Za-z0-9]{12}$');
          -- 0114 remints audit ids as UUID v7 text; the audit writer supplies its own.
          ALTER TABLE identity_audit_log ALTER COLUMN id DROP DEFAULT;
          ALTER TABLE identity_audit_log ALTER COLUMN id TYPE text USING id::text;
        `);
      } finally {
        client.release();
      }

      const identityTransactor = new SqlIdentityTransactor(
        postgresEngine(pool, { detached: true })
      );
      const identityAudit = new SqlIdentityAuditWriter();
      const authorization = new IdentityAuthorizationService({
        users,
        directory: new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true })),
        transactor: identityTransactor,
        audit: identityAudit
      });
      const accountStore = new SqlServiceAccountStore(postgresEngine(pool, { detached: true }));
      const accounts = new ServiceAccountService({
        store: accountStore,
        authorization,
        transactor: identityTransactor,
        audit: identityAudit,
        now: () => FIXED_NOW
      });

      const keysStore = new SqlGatewayApiKeyStore(postgresEngine(pool, { detached: true }));
      const governedStore = new SqlGovernedKeyStore(postgresEngine(pool, { detached: true }));
      const governed = new GovernedGatewayKeyService({
        store: governedStore,
        accounts: accounts.authority,
        permissions: createIdentityPermissionPort(authorization),
        transactor: new SqlGatewayKeyTransactor(postgresEngine(pool, { detached: true })),
        audit: new SqlGatewayKeyAuditWriter(),
        now: () => FIXED_NOW
      });
      world = {
        pool,
        accounts,
        accountStore,
        keys: new GatewayKeyService(keysStore, {
          now: () => FIXED_NOW,
          accounts: isAccountActiveReader(accountStore)
        }),
        governedStore,
        governed
      };
    } catch (error) {
      await world?.pool.end().catch(() => undefined);
      if (admin) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
        await admin.end().catch(() => undefined);
      }
      throw error;
    }
  }, 180_000);

  afterAll(async () => {
    await world?.pool.end().catch(() => undefined);
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
  }, 60_000);

  function keyError(code: string): (e: unknown) => boolean {
    return (e: unknown) => e instanceof GatewayKeyError && e.code === code;
  }

  async function seedAccount(overrides: Record<string, unknown> = {}): Promise<string> {
    const record = await world!.accounts.create(MANAGER, {
      tenantId: TENANT,
      name: `CI Bot ${randomBytes(3).toString('hex')}`,
      scopes: ['models.read', 'models.generate'],
      endpointScope: ['/v1/chat'],
      modelScope: ['gpt-x'],
      workspaceScope: [],
      ipAllowlist: [],
      ...overrides
    });
    return record.id;
  }

  it('describes pre-P01c rows with the forward-only defaults', async () => {
    const { pool, keys } = world!;
    // A minimal 0010-shaped row (the columns P09 knew) takes the defaults.
    await pool.query(
      `INSERT INTO gateway_api_keys (id, tenant_id, name, token_preview, token_hash)
       VALUES ('gk_p09', '${TENANT}', 'p09-personal', 'lkdg_old…abcd', 'v2:pre-p01c')`
    );
    const view = await new SqlGatewayApiKeyStore(postgresEngine(pool, { detached: true })).findById(
      TENANT,
      'gk_p09'
    );
    expect(view).toMatchObject({
      id: 'gk_p09',
      purpose: 'general',
      appKind: 'api_key',
      hashScheme: CURRENT_HASH_SCHEME,
      serviceAccountId: null,
      rotationDueAt: null
    });
    expect(keys).toBeDefined();
  });

  it('governs accounts through the owner-joined SQL with audit', async () => {
    const { pool, accounts } = world!;
    const created = await accounts.create(MANAGER, {
      tenantId: TENANT,
      name: 'Owner Join Bot',
      scopes: ['models.read']
    });
    expect(created.ownerUserId).toBe('manager'); // blank owner → acting manager
    expect(created.status).toBe('active');

    for (const [name, owner] of [
      ['Ghost Owner Bot', 'no-such-user'],
      ['Suspended Owner Bot', 'suspended-owner']
    ] as const) {
      const failure = await accounts
        .create(MANAGER, { tenantId: TENANT, name, ownerUserId: owner })
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(String((failure as { code?: string })?.code)).toBe('invalid_owner');
    }

    const audit = await pool.query(
      `SELECT action, actor_user_id FROM identity_audit_log
       WHERE resource_id = $1 AND resource_type = 'service_account'`,
      [created.id]
    );
    expect(audit.rows).toEqual([
      { action: 'identity.service_accounts.create', actor_user_id: 'manager' }
    ]);
  });

  it('runs the governed create→verify→rotate→revoke chain with one key authority', async () => {
    const { pool, accountStore, keys, governedStore, governed } = world!;
    const accountId = await seedAccount();
    const { key, token } = await governed.create(MANAGER, {
      serviceAccountId: accountId,
      name: 'deploy',
      scopes: ['models.read']
    });
    expect(key.userId).toBe('manager'); // attribution: grant owner
    expect(key.scopes).toEqual({
      names: ['models.read'],
      endpoints: ['/v1/chat'],
      models: ['gpt-x']
    });

    await expect(keys.verify(token)).resolves.toMatchObject({
      id: key.id,
      serviceAccountId: accountId
    });

    const rotated = await governed.rotate(MANAGER, key.id, { overlapHours: 2 });
    expect(rotated.key.name).toBe('Rotated API Key');
    // Overlap window: both tokens valid at the fixed clock.
    await expect(keys.verify(token)).resolves.toMatchObject({ id: key.id });
    await expect(keys.verify(rotated.token)).resolves.toMatchObject({ id: rotated.key.id });

    // Past the deadline: the old token is rejected distinctly, then swept.
    const laterKeys = new GatewayKeyService(
      new SqlGatewayApiKeyStore(postgresEngine(pool, { detached: true })),
      {
        now: () => LATER,
        accounts: isAccountActiveReader(accountStore)
      }
    );
    await expect(laterKeys.verify(token)).rejects.toSatisfy(keyError('gateway_key_rotation_due'));
    expect(await governedStore.revokeDueRotations(LATER.toISOString())).toBeGreaterThanOrEqual(1);
    await expect(laterKeys.verify(token)).rejects.toSatisfy(keyError('gateway_key_revoked'));

    const revoked = await governed.revoke(MANAGER, rotated.key.id);
    expect(revoked.status).toBe('revoked');
    await expect(keys.verify(rotated.token)).rejects.toSatisfy(keyError('gateway_key_revoked'));

    const audit = await pool.query(
      `SELECT action, payload->>'replacement_id' AS replacement
       FROM identity_audit_log
       WHERE tenant_id = $1 AND resource_type = 'gateway_api_key'
       ORDER BY id`,
      [TENANT]
    );
    const actions = audit.rows.map((row: { action: string }) => row.action);
    expect(actions).toContain('gateway.tenant_api_key.create');
    expect(actions).toContain('gateway.tenant_api_key.rotate');
    expect(actions).toContain('gateway.tenant_api_key.revoke');
    const rotateRow = audit.rows.find(
      (row: { action: string }) => row.action === 'gateway.tenant_api_key.rotate'
    );
    expect(rotateRow.replacement).toBe(rotated.key.id);
  });

  it('enforces subset-or-inherited scopes and the api.manage gate on PG', async () => {
    const { pool, governed } = world!;
    const accountId = await seedAccount();
    await expect(
      governed.create(MANAGER, {
        serviceAccountId: accountId,
        name: 'x',
        scopes: ['models.read', 'admin']
      })
    ).rejects.toSatisfy(keyError('gateway_key_forbidden'));

    await expect(
      governed.create(
        { tenantId: TENANT, userId: 'plain' },
        {
          serviceAccountId: accountId,
          name: 'x'
        }
      )
    ).rejects.toSatisfy(keyError('gateway_key_forbidden'));

    const bound = await pool.query(
      `SELECT count(*)::int AS n FROM gateway_api_keys WHERE service_account_id = $1`,
      [accountId]
    );
    expect(bound.rows[0].n).toBe(0); // rejected before any write
  });

  it('rejects bound-key authentication the moment the account is disabled', async () => {
    const { accounts, keys, governed } = world!;
    const accountId = await seedAccount();
    const { token } = await governed.create(MANAGER, { serviceAccountId: accountId, name: 'k' });
    await expect(keys.verify(token)).resolves.toMatchObject({ serviceAccountId: accountId });

    await accounts.update(MANAGER, accountId, {
      tenantId: TENANT,
      name: 'Disabled Bot',
      status: 'disabled'
    });
    await expect(keys.verify(token)).rejects.toSatisfy(keyError('gateway_key_revoked'));
  });

  it('authenticates imported legacy rows by declared scheme and CAS-upgrades them', async () => {
    const { pool } = world!;
    const keysStore = new SqlGatewayApiKeyStore(postgresEngine(pool, { detached: true }));
    const v1Token = `sk-tl-${randomBytes(24).toString('base64url')}`;
    await pool.query(
      `INSERT INTO gateway_api_keys
         (id, tenant_id, name, token_preview, token_hash, hash_scheme, service_account_id)
       VALUES ('gk_legacy_v1', '${TENANT}', 'imported v1', 'sk-tl-AA…1234', $1,
               'legacy-sha256-hex', NULL)`,
      [legacySha256Hex(v1Token)]
    );
    await expect(world!.keys.verify(v1Token)).resolves.toMatchObject({ id: 'gk_legacy_v1' });
    const v1Row = await keysStore.findById(TENANT, 'gk_legacy_v1');
    expect(v1Row?.hashScheme).toBe(CURRENT_HASH_SCHEME);
    expect(v1Row?.tokenHash).toBe(hashGatewayToken(v1Token));

    // Legacy v2 needs the deployment pepper: without it the row is
    // unreachable; with it, first use upgrades to the current scheme.
    const v2Token = `sk-tl-${randomBytes(24).toString('base64url')}`;
    await pool.query(
      `INSERT INTO gateway_api_keys
         (id, tenant_id, name, token_preview, token_hash, hash_scheme, service_account_id)
       VALUES ('gk_legacy_v2', '${TENANT}', 'imported v2', 'sk-tl-BB…5678', $1,
               'legacy-hmac-sha256-b64', NULL)`,
      [legacyHmacB64(v2Token, PEPPER)]
    );
    const unpeppered = new GatewayKeyService(keysStore, { now: () => FIXED_NOW });
    await expect(unpeppered.verify(v2Token)).rejects.toSatisfy(keyError('gateway_key_invalid'));
    const peppered = new GatewayKeyService(keysStore, {
      now: () => FIXED_NOW,
      legacyPepper: PEPPER
    });
    await expect(peppered.verify(v2Token)).resolves.toMatchObject({ id: 'gk_legacy_v2' });
    const v2Row = await keysStore.findById(TENANT, 'gk_legacy_v2');
    expect(v2Row?.hashScheme).toBe(CURRENT_HASH_SCHEME);
  });

  it('rolls the key write back when the same-transaction audit fails', async () => {
    const { pool, accounts, accountStore, governedStore } = world!;
    const accountId = await seedAccount();
    const before = await pool.query(
      `SELECT count(*)::int AS n FROM gateway_api_keys WHERE tenant_id = $1`,
      [TENANT]
    );
    const authorization = new IdentityAuthorizationService({
      users: new HistoricalIdentityStore(pool),
      directory: new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true })),
      transactor: new SqlIdentityTransactor(postgresEngine(pool, { detached: true })),
      audit: new SqlIdentityAuditWriter()
    });
    const failing = new GovernedGatewayKeyService({
      store: governedStore,
      accounts: accounts.authority,
      permissions: createIdentityPermissionPort(authorization),
      transactor: new SqlGatewayKeyTransactor(postgresEngine(pool, { detached: true })),
      audit: {
        record: async () => {
          throw new Error('audit down');
        }
      },
      now: () => FIXED_NOW
    });
    await expect(
      failing.create(MANAGER, { serviceAccountId: accountId, name: 'doomed' })
    ).rejects.toThrow('audit down');
    const after = await pool.query(
      `SELECT count(*)::int AS n FROM gateway_api_keys WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect(accountStore).toBeDefined();
  });

  it('RESTRICTs account deletion while a key is bound and rejects foreign tx handles', async () => {
    const { pool, governed, governedStore } = world!;
    const accountId = await seedAccount();
    await governed.create(MANAGER, { serviceAccountId: accountId, name: 'bound' });
    await expect(
      pool.query(`DELETE FROM identity_service_accounts WHERE id = $1`, [accountId])
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(23503|23001)$/) });
    expect(
      (await pool.query('SELECT id FROM identity_service_accounts WHERE id=$1', [accountId]))
        .rowCount
    ).toBe(1);

    const record: GatewayApiKeyRecord = {
      id: 'gk_bad',
      tenantId: TENANT,
      userId: null,
      name: 'x',
      tokenPreview: 'x',
      tokenHash: 'x',
      scopes: {},
      status: 'active',
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
      serviceAccountId: null,
      purpose: 'general',
      appKind: 'api_key',
      rotationDueAt: null,
      hashScheme: CURRENT_HASH_SCHEME
    };
    for (const bad of [null, undefined, {}, { gatewayKeyTx: 'forged' }]) {
      await expect(governedStore.insertKey(record, bad as never)).rejects.toThrow(
        'transaction handle required'
      );
    }
  });

  it('round 2 §4: revision starts at 1 and advances once per committed update', async () => {
    const { pool, accounts } = world!;
    const accountId = await seedAccount();
    await expect(
      accounts.authority.read({ tenantId: TENANT, subjectId: accountId })
    ).resolves.toMatchObject({ revision: 1 });

    await accounts.update(MANAGER, accountId, { tenantId: TENANT, name: 'Revised Bot' });
    await expect(
      accounts.authority.read({ tenantId: TENANT, subjectId: accountId })
    ).resolves.toMatchObject({ revision: 2 });

    // The committed update's audit carries the revision it produced.
    const audit = await pool.query(
      `SELECT payload->>'revision' AS revision FROM identity_audit_log
       WHERE resource_id = $1 AND action = 'identity.service_accounts.update'
       ORDER BY id DESC LIMIT 1`,
      [accountId]
    );
    expect(audit.rows[0].revision).toBe('2');
  });

  it('round 2 §4: readPrincipal joins live owner facts; a deleted owner reads missing', async () => {
    const { pool, accounts } = world!;
    const accountId = await seedAccount({ ownerUserId: 'plain' });
    const read = () => accounts.authority.read({ tenantId: TENANT, subjectId: accountId });

    await expect(read()).resolves.toMatchObject({ owner: { userId: 'plain', status: 'active' } });

    try {
      await pool.query(`UPDATE identity_users SET status = 'suspended' WHERE id = 'plain'`);
      await expect(read()).resolves.toMatchObject({
        owner: { userId: 'plain', status: 'suspended' }
      });
    } finally {
      await pool.query(`UPDATE identity_users SET status = 'active' WHERE id = 'plain'`);
    }

    // No key is bound to this account yet, so deleting the owner succeeds;
    // the FK sets owner_user_id NULL and the next read reports 'missing'
    // (the revalidation semantics: no live owner, no allow).
    await pool.query(`DELETE FROM identity_users WHERE id = 'plain'`);
    await expect(read()).resolves.toMatchObject({
      owner: { userId: '', status: 'missing' },
      status: 'active' // the account row itself is untouched
    });
  });

  it('round 2 §5: verifies the governed rotation link and records service-actor rejections', async () => {
    const { pool, accountStore, keys, governed, governedStore } = world!;
    const accountId = await seedAccount({
      scopes: ['models.read'],
      endpointScope: [],
      modelScope: []
    });
    const { key } = await governed.create(MANAGER, {
      serviceAccountId: accountId,
      name: 'held',
      scopes: ['models.read']
    });

    // No rotation yet: no recorded link to hand over to.
    await expect(
      keys.verifyRotationLink({ tenantId: TENANT, subjectId: accountId, heldCredentialId: key.id })
    ).resolves.toEqual({ ok: false, reason: 'no_link', proposedCredentialId: null });

    const rotated = await governed.rotate(MANAGER, key.id, { overlapHours: 2 });
    await expect(
      keys.verifyRotationLink({ tenantId: TENANT, subjectId: accountId, heldCredentialId: key.id })
    ).resolves.toMatchObject({ ok: true, replacement: { id: rotated.key.id } });

    // The hand-over survives past the overlap deadline (the held row is read
    // raw) — that is exactly when a still-pending run must move on.
    const laterKeys = new GatewayKeyService(
      new SqlGatewayApiKeyStore(postgresEngine(pool, { detached: true })),
      {
        now: () => LATER,
        accounts: isAccountActiveReader(accountStore)
      }
    );
    await expect(
      laterKeys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: accountId,
        heldCredentialId: key.id
      })
    ).resolves.toMatchObject({ ok: true, replacement: { id: rotated.key.id } });

    // The successor re-issued the held key's narrowed scopes — the governed
    // rotate builds them from the row MARK_ROTATION_SQL RETURNINGs.
    expect(rotated.key.scopes).toEqual(key.scopes);

    // A hand-wired WIDER successor is a recorded, recoverable rejection: the
    // ungated create path records no scope dims (unrestricted = expansion).
    const wide = await keys.create({
      tenantId: TENANT,
      serviceAccountId: accountId,
      name: 'wide'
    });
    const marked = await new SqlGatewayKeyTransactor(
      postgresEngine(pool, { detached: true })
    ).within((tx) =>
      governedStore.markRotationDue(
        TENANT,
        accountId,
        key.id,
        new Date(FIXED_NOW.getTime() + 3_600_000).toISOString(),
        wide.key.id,
        tx
      )
    );
    expect(marked).toMatchObject({ id: key.id, replacementKeyId: wide.key.id }); // RETURNING
    await expect(
      keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: accountId,
        heldCredentialId: key.id,
        proposedCredentialId: wide.key.id
      })
    ).resolves.toMatchObject({
      ok: false,
      reason: 'scope_expansion',
      proposedCredentialId: wide.key.id
    });

    await governed.recordRotationLinkRejection({
      tenantId: TENANT,
      subjectId: accountId,
      heldCredentialId: key.id,
      proposedCredentialId: wide.key.id,
      reason: 'scope_expansion'
    });
    const rejection = await pool.query(
      `SELECT actor_user_id, actor_kind, actor_subject_id,
              payload->>'reason' AS reason, payload->>'recoverable' AS recoverable
       FROM identity_audit_log
       WHERE action = 'gateway.tenant_api_key.rotation_link_rejected' AND resource_id = $1`,
      [key.id]
    );
    expect(rejection.rows).toEqual([
      {
        actor_user_id: null,
        actor_kind: 'service',
        actor_subject_id: accountId,
        reason: 'scope_expansion',
        recoverable: 'true'
      }
    ]);
  });
});

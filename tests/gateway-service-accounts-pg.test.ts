import { HistoricalIdentityStore } from './helpers/historical-identity-store.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig, type DatabaseConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { migrateBaselineBefore } from './helpers/migration-baseline.js';
import { dropTestSchema } from './helpers/bounded-test-database.js';
import {
  IdentityAuthorizationService,
  SqlIdentityAuditWriter,
  SqlIdentityStore,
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
      await migrateBaselineBefore(admin, '0040', schemaName);
      await admin.query(`INSERT INTO identity_tenants (id, name) VALUES ('${TENANT}', 'P01c Co')`);
      const legacyUsers = new HistoricalIdentityStore(admin, {
        preMigrationProjectionWrites: true
      });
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
      await admin.query(
        `UPDATE identity_users SET status = 'suspended' WHERE id = 'suspended-owner'`
      );

      await admin.query(
        `INSERT INTO gateway_api_keys (id, tenant_id, name, token_preview, token_hash)
         VALUES ('gk_p09', '${TENANT}', 'p09-personal', 'lkdg_old…abcd', 'v2:pre-p01c')`
      );

      await migrate(admin, resolve('migrations'), schemaName, {
        allowUuidV7DataRewrite: true,
        allowRuntimeIdentityRename: true
      });
      const pool = createPool(scoped, () => {});
      const users = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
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
        await dropTestSchema(admin, schemaName).catch(() => undefined);
        await admin.end().catch(() => undefined);
      }
      throw error;
    }
  }, 180_000);

  afterAll(async () => {
    await world?.pool.end().catch(() => undefined);
    if (admin) {
      await dropTestSchema(admin, schemaName).catch(() => undefined);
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
    const view = await new SqlGatewayApiKeyStore(postgresEngine(pool, { detached: true })).findById(
      TENANT,
      'gk_p09'
    );
    expect(view).toMatchObject({
      id: 'gk_p09',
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
    expect(rotated.key.name).toBe('deploy');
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
    const v1Token = `keeco-sk-${randomBytes(24).toString('hex')}`;
    await pool.query(
      `INSERT INTO gateway_api_keys
         (id, tenant_id, name, token_preview, token_hash, hash_scheme, service_account_id)
       VALUES ('gk_legacy_v1', '${TENANT}', 'imported v1', 'keeco-sk-aaaa…1234', $1,
               'legacy-sha256-hex', NULL)`,
      [legacySha256Hex(v1Token)]
    );
    await expect(world!.keys.verify(v1Token)).resolves.toMatchObject({ id: 'gk_legacy_v1' });
    const v1Row = await keysStore.findById(TENANT, 'gk_legacy_v1');
    expect(v1Row?.hashScheme).toBe(CURRENT_HASH_SCHEME);
    expect(v1Row?.tokenHash).toBe(hashGatewayToken(v1Token));

    // Legacy v2 needs the deployment pepper: without it the row is
    // unreachable; with it, first use upgrades to the current scheme.
    const v2Token = `keeco-sk-${randomBytes(24).toString('hex')}`;
    await pool.query(
      `INSERT INTO gateway_api_keys
         (id, tenant_id, name, token_preview, token_hash, hash_scheme, service_account_id)
       VALUES ('gk_legacy_v2', '${TENANT}', 'imported v2', 'keeco-sk-bbbb…5678', $1,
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
      users: new SqlIdentityStore(postgresEngine(pool, { detached: true })),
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

    // Release the fixture's billing reference before testing ON DELETE SET NULL.
    await pool.query(`DELETE FROM billing_account_subjects WHERE user_id = 'plain'`);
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
        rotated.key.id,
        new Date(FIXED_NOW.getTime() + 3_600_000).toISOString(),
        wide.key.id,
        tx
      )
    );
    expect(marked).toMatchObject({ id: rotated.key.id, replacementKeyId: wide.key.id }); // RETURNING
    await expect(
      keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: accountId,
        heldCredentialId: rotated.key.id,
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
      heldCredentialId: rotated.key.id,
      proposedCredentialId: wide.key.id,
      reason: 'scope_expansion'
    });
    const rejection = await pool.query(
      `SELECT actor_user_id, actor_kind, actor_subject_id,
              payload->>'reason' AS reason, payload->>'recoverable' AS recoverable
       FROM identity_audit_log
       WHERE action = 'gateway.tenant_api_key.rotation_link_rejected' AND resource_id = $1`,
      [rotated.key.id]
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

import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  AccountIdentityService,
  LoginThrottle,
  IdentityAuthorizationService,
  SqlIdentityStore,
  SqlRoleDirectoryStore,
  SqlIdentityTransactor,
  SqlIdentityAuditWriter
} from '@keeco/identity';
import {
  CapabilityPermissions,
  readEnterpriseCapabilityPolicyEvidence
} from '@keeco/execution-plane';
import { registerCapabilityPermissionRoutes } from '../apps/api/src/capability-permissions.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

async function world(capability = 'knowledge.search') {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent test database required');
  const schema = `policy_evidence_${randomBytes(6).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 600_000,
    rememberMeTtlMs: 600_000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60_000 })
  });
  const directory = new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true }));
  const authorization = new IdentityAuthorizationService({
    users: new SqlIdentityStore(postgresEngine(pool, { detached: true })),
    directory,
    transactor: null,
    audit: null
  });
  const app = Fastify();
  const close = async () => {
    await app.close();
    authorization.close();
    await authorization.drain();
    accounts.close();
    await accounts.drain();
    await dropTestSchema(pool, schema);
    await pool.end();
  };
  try {
    await migrate(pool, resolve('migrations'), schema);
    const { login } = await accounts.register({
      email: 'policy@example.test',
      password: 'Isolated-Policy-2026!',
      ip: null,
      userAgent: null
    });
    const auth = login.principal.authentication;
    const tenantId = newEntityId(),
      memberId = newEntityId();
    await pool.query(
      "INSERT INTO identity_tenants(id,name,status,kind) VALUES($1,'Policy enterprise','active','organization')",
      [tenantId]
    );
    await pool.query(
      `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
      VALUES($1,$2,'policy-member@example.test','Policy member','active','[]','',now(),now())`,
      [memberId, tenantId]
    );
    await pool.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
      [memberId, auth.accountId, tenantId]
    );
    await pool.query(
      "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin'",
      [memberId]
    );
    const catalog = [
      {
        id: capability,
        capability,
        title: 'Search',
        domain: '知识',
        registered: true,
        sideEffect: 'none' as const,
        schema: { type: 'object' }
      }
    ];
    const permissions = new CapabilityPermissions(pool, () => catalog);
    const gate: { afterCheck?: () => Promise<void> } = {};
    // A real account-session proof enters through this isolated trusted HTTP seam.
    app.addHook('onRequest', async (request) => {
      request.accountPrincipal = { authentication: auth } as never;
    });
    registerCapabilityPermissionRoutes(app, permissions, async (user, permission) => {
      const decision = await authorization.authorize({
        subjectId: user.id,
        scope: { kind: 'tenant', tenantId: user.tenantId },
        permission
      });
      await gate.afterCheck?.();
      return decision.allowed;
    });
    const command = {
      tenantId,
      capability,
      allowUse: true,
      allowDelegation: true,
      allowPersistent: true,
      revision: 0
    };
    const write = (value: typeof command & { requireConfirmation?: boolean }) =>
      app.inject({
        method: 'POST',
        url: `/api/v1/capability-permission-policies?tenantId=${tenantId}`,
        payload: value
      });
    return {
      pool,
      schema,
      close,
      permissions,
      authorization,
      auth,
      tenantId,
      memberId,
      gate,
      command,
      write
    };
  } catch (error) {
    await close();
    throw error;
  }
}

describe.skipIf(!existsSync('.local/test-database.yaml'))(
  'enterprise capability policy evidence in isolated PostgreSQL',
  () => {
    it('binds the issuing directory mapping and rejects same-permission mapping drift', async () => {
      const w = await world();
      try {
        await w.pool.query(
          "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='api_admin'",
          [w.memberId]
        );
        const directory = new SqlRoleDirectoryStore(postgresEngine(w.pool, { detached: true }));
        const before = await directory.effectiveAccess(w.tenantId, w.memberId);
        await w.pool
          .query(`CREATE FUNCTION change_policy_mapping() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          DELETE FROM identity_role_permissions WHERE role_id=(SELECT id FROM identity_roles WHERE code='tenant_admin') AND permission_id=(SELECT id FROM identity_permissions WHERE code='workspace.access');
          RETURN NEW; END $$`);
        await w.pool.query(
          'CREATE TRIGGER change_policy_mapping AFTER INSERT ON capability_enterprise_policies FOR EACH ROW EXECUTE FUNCTION change_policy_mapping()'
        );
        await expect(w.permissions.setEnterprisePolicy(w.auth, w.command)).rejects.toThrow(
          'policy_authority_changed'
        );
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policy_events')).rows
        ).toHaveLength(0);
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policies')).rows
        ).toHaveLength(0);
        expect(await directory.effectiveAccess(w.tenantId, w.memberId)).toEqual(before);
        await w.pool.query('DROP TRIGGER change_policy_mapping ON capability_enterprise_policies');
        const receipt = await w.permissions.setEnterprisePolicy(w.auth, w.command);
        const history = await readEnterpriseCapabilityPolicyEvidence(w.pool, receipt.basis);
        expect(history?.governance).toMatchObject({
          rolePermissions: (await directory.governanceAuthority(w.tenantId, w.memberId)).roles
        });
      } finally {
        await w.close();
      }
    });
    it('records the actual manager role binding receipt while still checking current governance rights', async () => {
      const w = await world();
      const governor = newEntityId(),
        account = newEntityId();
      const roles = new IdentityAuthorizationService({
        users: new SqlIdentityStore(postgresEngine(w.pool, { detached: true })),
        directory: new SqlRoleDirectoryStore(postgresEngine(w.pool, { detached: true })),
        transactor: new SqlIdentityTransactor(postgresEngine(w.pool, { detached: true })),
        audit: new SqlIdentityAuditWriter()
      });
      try {
        await w.pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [account]);
        await w.pool.query(
          "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,'governor@example.test','Governor','active','[]','unusable:test',now(),now())",
          [governor, w.tenantId]
        );
        await w.pool.query(
          'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
          [governor, account, w.tenantId]
        );
        await w.pool.query(
          "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin'",
          [governor]
        );
        const receipt = await roles.replaceUserRoles({
          actor: { userId: governor, tenantId: w.tenantId },
          tenantId: w.tenantId,
          userId: w.memberId,
          roles: ['tenant_admin']
        });
        if (receipt.status !== 'recorded') throw new Error('Missing role receipt');
        const policy = await w.permissions.setEnterprisePolicy(w.auth, w.command);
        const historical = await readEnterpriseCapabilityPolicyEvidence(w.pool, policy.basis);
        expect(historical?.governance).toMatchObject({
          roleBasis: [receipt.basis],
          roleBasisStatus: 'recorded'
        });
        await roles.replaceUserRoles({
          actor: { userId: governor, tenantId: w.tenantId },
          tenantId: w.tenantId,
          userId: w.memberId,
          roles: ['member']
        });
        await expect(
          w.permissions.setEnterprisePolicy(w.auth, { ...w.command, revision: 1 })
        ).rejects.toThrow('policy_management_forbidden');
        expect(await readEnterpriseCapabilityPolicyEvidence(w.pool, policy.basis)).toEqual(
          historical
        );
      } finally {
        roles.close();
        await roles.drain();
        await w.close();
      }
    });
    it('persists the effective policy revision and preserved confirmation flag, not the partial request', async () => {
      const w = await world();
      try {
        expect((await w.write({ ...w.command, requireConfirmation: true })).statusCode).toBe(200);
        const updated = await w.write({ ...w.command, allowPersistent: false, revision: 1 });
        expect(updated.statusCode, updated.body).toBe(200);
        const event = (
          await w.pool.query(
            'SELECT * FROM capability_enterprise_policy_events ORDER BY revision DESC LIMIT 1'
          )
        ).rows[0];
        expect(event.policy).toMatchObject({
          schemaVersion: 1,
          revision: 2,
          requireConfirmation: true,
          allowPersistent: false
        });
        expect(event.policy.governance).toMatchObject({
          accountId: w.auth.accountId,
          memberId: w.memberId,
          permission: 'capability.policy.manage'
        });
      } finally {
        await w.close();
      }
    });
    it('refuses a manager whose directory permission is revoked after the HTTP preflight', async () => {
      const w = await world();
      try {
        w.gate.afterCheck = async () => {
          await w.pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [w.memberId]);
        };
        const result = await w.write(w.command);
        expect(result.statusCode, result.body).toBe(403);
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policies')).rows
        ).toHaveLength(0);
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policy_events')).rows
        ).toHaveLength(0);
      } finally {
        await w.close();
      }
    });
    it('does not accept direct domain writes from ordinary members or apply enterprise policy to personal resources', async () => {
      const w = await world();
      try {
        const personal = (await w.permissions.identity(w.auth)).contexts.find(
          (c) => c.kind === 'personal'
        )!;
        await expect(
          w.permissions.setEnterprisePolicy(w.auth, { ...w.command, tenantId: personal.tenantId })
        ).rejects.toThrow('policy_management_forbidden');
        await w.pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [w.memberId]);
        await expect(w.permissions.setEnterprisePolicy(w.auth, w.command)).rejects.toThrow(
          'policy_management_forbidden'
        );
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policy_events')).rows
        ).toHaveLength(0);
      } finally {
        await w.close();
      }
    });
    it('rolls back policy and event when the directory authority changes inside the transaction', async () => {
      const w = await world();
      try {
        await w.pool
          .query(`CREATE FUNCTION withdraw_policy_manager() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN DELETE FROM identity_user_roles WHERE user_id=NEW.updated_by; RETURN NEW; END $$`);
        await w.pool
          .query(`CREATE TRIGGER withdraw_policy_manager AFTER INSERT ON capability_enterprise_policies
          FOR EACH ROW EXECUTE FUNCTION withdraw_policy_manager()`);
        await expect(w.permissions.setEnterprisePolicy(w.auth, w.command)).rejects.toThrow(
          'policy_management_forbidden'
        );
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policies')).rows
        ).toHaveLength(0);
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policy_events')).rows
        ).toHaveLength(0);
        expect(
          (await w.pool.query('SELECT * FROM identity_user_roles WHERE user_id=$1', [w.memberId]))
            .rows
        ).toHaveLength(1);
      } finally {
        await w.close();
      }
    });
    it('rejects changed persisted evidence and recovers the same command after the fault is removed', async () => {
      const w = await world();
      try {
        await w.pool
          .query(`CREATE FUNCTION change_policy_event() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN NEW.policy=jsonb_set(NEW.policy,'{allowUse}','false'::jsonb); RETURN NEW; END $$`);
        await w.pool
          .query(`CREATE TRIGGER change_policy_event BEFORE INSERT ON capability_enterprise_policy_events
          FOR EACH ROW EXECUTE FUNCTION change_policy_event()`);
        await expect(w.permissions.setEnterprisePolicy(w.auth, w.command)).rejects.toThrow(
          'policy_evidence_mismatch'
        );
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policies')).rows
        ).toHaveLength(0);
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policy_events')).rows
        ).toHaveLength(0);
        await w.pool.query(
          'DROP TRIGGER change_policy_event ON capability_enterprise_policy_events'
        );
        const saved = await w.permissions.setEnterprisePolicy(w.auth, w.command);
        expect(saved.revision).toBe(1);
        expect(await readEnterpriseCapabilityPolicyEvidence(w.pool, saved.basis)).toMatchObject({
          revision: 1,
          allowUse: true
        });
      } finally {
        await w.close();
      }
    });
    it('resolves exact historical evidence across connections without treating it as a current grant', async () => {
      const w = await world();
      try {
        const saved = await w.permissions.setEnterprisePolicy(w.auth, w.command);
        const next = await w.permissions.setEnterprisePolicy(w.auth, {
          ...w.command,
          allowUse: false,
          revision: 1
        });
        const client = await w.pool.connect();
        try {
          expect(await readEnterpriseCapabilityPolicyEvidence(client, saved.basis)).toMatchObject({
            revision: 1,
            allowUse: true
          });
          expect(await readEnterpriseCapabilityPolicyEvidence(client, next.basis)).toMatchObject({
            revision: 2,
            allowUse: false
          });
          expect(
            await readEnterpriseCapabilityPolicyEvidence(client, { ...saved.basis, revision: '2' })
          ).toBeNull();
          expect(
            await readEnterpriseCapabilityPolicyEvidence(client, {
              ...saved.basis,
              contentDigest: `sha256:${'0'.repeat(64)}`
            })
          ).toBeNull();
          expect(
            await readEnterpriseCapabilityPolicyEvidence(client, {
              ...saved.basis,
              scope: { ...saved.basis.scope, userId: newEntityId() }
            })
          ).toBeNull();
        } finally {
          client.release();
        }
        expect(
          (await w.permissions.contexts(w.auth, w.command.capability)).contexts.some(
            (c) => c.id === w.memberId
          )
        ).toBe(false);
        const oldId = newEntityId();
        await w.pool.query(
          'INSERT INTO capability_enterprise_policy_events(id,tenant_id,capability,policy,revision,updated_by) VALUES($1,$2,$3,$4,0,$5)',
          [oldId, w.tenantId, w.command.capability, w.command, w.memberId]
        );
        expect(
          await readEnterpriseCapabilityPolicyEvidence(w.pool, {
            ...saved.basis,
            id: oldId,
            revision: '0'
          })
        ).toBeNull();
      } finally {
        await w.close();
      }
    });
    it('binds a resource switch to the exact enterprise policy event', async () => {
      const w = await world('computer.open');
      try {
        const issued = await w.permissions.setEnterprisePolicy(w.auth, w.command);
        await w.permissions.setResourceAccess(w.auth, w.command.capability, true, 0);
        expect(
          (await w.pool.query('SELECT * FROM account_capability_setting_events')).rows[0]
            .policy_basis
        ).toEqual([issued.basis]);
      } finally {
        await w.close();
      }
    });
    it('refuses a new enterprise grant if the original policy event is missing', async () => {
      const w = await world('computer.open');
      try {
        await w.permissions.setEnterprisePolicy(w.auth, w.command);
        await w.pool.query('DELETE FROM capability_enterprise_policy_events');
        await expect(
          w.permissions.setResourceAccess(w.auth, w.command.capability, true, 0)
        ).rejects.toThrow('policy_evidence_required');
        expect(
          (await w.pool.query('SELECT * FROM account_capability_setting_events')).rows
        ).toHaveLength(0);
      } finally {
        await w.close();
      }
    });
    it('commits one exact policy event under competing revisions', async () => {
      const w = await world();
      try {
        const outcomes = await Promise.allSettled([
          w.permissions.setEnterprisePolicy(w.auth, w.command),
          w.permissions.setEnterprisePolicy(w.auth, { ...w.command, requireConfirmation: true })
        ]);
        expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policy_events')).rows
        ).toHaveLength(1);
        const event = (await w.pool.query('SELECT policy FROM capability_enterprise_policy_events'))
          .rows[0].policy;
        const policy = (
          await w.pool.query(
            'SELECT revision,require_confirmation FROM capability_enterprise_policies'
          )
        ).rows[0];
        expect(event).toMatchObject({
          revision: policy.revision,
          requireConfirmation: policy.require_confirmation
        });
      } finally {
        await w.close();
      }
    });
    it.each(['source', 'reference'] as const)(
      'rolls back the resource switch when %s evidence changes before commit',
      async (target) => {
        const w = await world('computer.open');
        try {
          await w.permissions.setEnterprisePolicy(w.auth, w.command);
          await w.pool
            .query(`CREATE FUNCTION change_grant_basis() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          ${
            target === 'source'
              ? "UPDATE capability_enterprise_policy_events SET policy=jsonb_set(policy,'{governance,roles}','[\"changed\"]'::jsonb);"
              : "UPDATE account_capability_setting_events SET policy_basis='[]'::jsonb WHERE id=NEW.id;"
          }
          RETURN NEW; END $$`);
          await w.pool.query(
            'CREATE TRIGGER change_grant_basis AFTER INSERT ON account_capability_setting_events FOR EACH ROW EXECUTE FUNCTION change_grant_basis()'
          );
          await expect(
            w.permissions.setResourceAccess(w.auth, w.command.capability, true, 0)
          ).rejects.toThrow('policy_evidence_changed');
          expect(
            (await w.pool.query('SELECT * FROM account_capability_settings')).rows
          ).toHaveLength(0);
          expect(
            (await w.pool.query('SELECT * FROM account_capability_setting_events')).rows
          ).toHaveLength(0);
          expect((await w.pool.query('SELECT * FROM capability_authorizations')).rows).toHaveLength(
            0
          );
          expect(
            (await w.pool.query('SELECT * FROM capability_authorization_events')).rows
          ).toHaveLength(0);
        } finally {
          await w.close();
        }
      }
    );
    it('enforces the saved rule for an authorized member and a restricted member', async () => {
      const w = await world();
      const accounts = new AccountIdentityService(w.pool, {
        sessionTtlMs: 600_000,
        rememberMeTtlMs: 600_000,
        throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60_000 })
      });
      const denied = Fastify();
      try {
        const { login } = await accounts.register({
          email: 'restricted-policy@example.test',
          password: 'Isolated-Policy-2026!',
          ip: null,
          userAgent: null
        });
        const restricted = login.principal.authentication;
        const restrictedMember = newEntityId();
        await w.pool.query(
          `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
          VALUES($1,$2,'restricted-member@example.test','Restricted member','active','[]','',now(),now())`,
          [restrictedMember, w.tenantId]
        );
        await w.pool.query(
          'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
          [restrictedMember, restricted.accountId, w.tenantId]
        );
        await w.pool.query(
          "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='member'",
          [restrictedMember]
        );
        denied.addHook('onRequest', async (request) => {
          request.accountPrincipal = { authentication: restricted } as never;
        });
        registerCapabilityPermissionRoutes(denied, w.permissions, async (user, permission) => {
          const decision = await w.authorization.authorize({
            subjectId: user.id,
            scope: { kind: 'tenant', tenantId: user.tenantId },
            permission
          });
          return decision.allowed;
        });
        const read = await denied.inject({
          method: 'GET',
          url: `/api/v1/capability-permission-policies?tenantId=${w.tenantId}`
        });
        const write = await denied.inject({
          method: 'POST',
          url: `/api/v1/capability-permission-policies?tenantId=${w.tenantId}`,
          payload: w.command
        });
        expect(read.statusCode, read.body).toBe(403);
        expect(write.statusCode, write.body).toBe(403);
        expect(
          (await w.pool.query('SELECT * FROM capability_enterprise_policies')).rows
        ).toHaveLength(0);
        const personal = (await w.permissions.identity(w.auth)).contexts.find(
          (context) => context.kind === 'personal'
        )!;
        const restrictedPersonal = (await w.permissions.identity(restricted)).contexts.find(
          (context) => context.kind === 'personal'
        )!;
        const issued = await w.permissions.setEnterprisePolicy(w.auth, w.command);
        expect(
          (await w.permissions.contexts(w.auth, w.command.capability)).contexts
            .map((context) => context.id)
            .sort()
        ).toEqual([personal.id, w.memberId].sort());
        expect(
          (await w.permissions.contexts(restricted, w.command.capability)).contexts
            .map((context) => context.id)
            .sort()
        ).toEqual([restrictedPersonal.id, restrictedMember].sort());
        const confirmed = await w.permissions.setEnterprisePolicy(w.auth, {
          ...w.command,
          requireConfirmation: true,
          revision: issued.revision
        });
        const authorized = await w.permissions.contexts(w.auth, w.command.capability);
        const limited = await w.permissions.contexts(restricted, w.command.capability);
        expect(authorized.contexts.find((context) => context.id === w.memberId)).toMatchObject({
          requiresConfirmation: true,
          canRemember: true
        });
        expect(authorized.contexts.find((context) => context.id === personal.id)).toMatchObject({
          requiresConfirmation: false,
          canRemember: true
        });
        expect(limited.contexts.find((context) => context.id === restrictedMember)).toMatchObject({
          requiresConfirmation: true,
          canRemember: true
        });
        const persistent = await w.permissions.setEnterprisePolicy(w.auth, {
          ...w.command,
          allowPersistent: false,
          requireConfirmation: true,
          revision: confirmed.revision
        });
        expect(
          (await w.permissions.contexts(w.auth, w.command.capability)).contexts.find(
            (context) => context.id === w.memberId
          )
        ).toMatchObject({ canRemember: false, requiresConfirmation: true });
        await w.permissions.setEnterprisePolicy(w.auth, {
          ...w.command,
          allowUse: false,
          allowDelegation: false,
          allowPersistent: false,
          revision: persistent.revision
        });
        expect(
          (await w.permissions.contexts(w.auth, w.command.capability)).contexts.some(
            (context) => context.id === w.memberId
          )
        ).toBe(false);
        expect(
          (await w.permissions.contexts(restricted, w.command.capability)).contexts.some(
            (context) => context.id === restrictedMember
          )
        ).toBe(false);
      } finally {
        await denied.close();
        accounts.close();
        await accounts.drain();
        await w.close();
      }
    });
  }
);

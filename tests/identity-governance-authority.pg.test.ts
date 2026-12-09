import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine, postgresTransactionEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  IdentityAuthorizationService,
  SqlIdentityStore,
  SqlRoleDirectoryStore,
  SqlIdentityTransactor,
  SqlIdentityAuditWriter
} from '@keeco/identity';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

async function world(throughVersion?: string) {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent test database required');
  const schema = `governance_authority_${randomBytes(6).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  const users = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
  const directory = new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true }));
  const transactor = new SqlIdentityTransactor(postgresEngine(pool, { detached: true }));
  const audit = new SqlIdentityAuditWriter();
  const gate: { afterAudit?: () => Promise<void> } = {};
  const service = new IdentityAuthorizationService({
    users,
    directory,
    transactor,
    customRolesEnabled: true,
    audit: {
      record: async (entry, tx) => {
        const receipt = await audit.record(entry, tx);
        await gate.afterAudit?.();
        return receipt;
      }
    }
  });
  const tenantId = newEntityId(),
    actorId = newEntityId(),
    targetId = newEntityId();
  const accountId = newEntityId(),
    targetAccountId = newEntityId(),
    roleId = newEntityId();
  const actor = { userId: actorId, tenantId };
  const close = async () => {
    service.close();
    await service.drain();
    await dropTestSchema(pool, schema);
    await pool.end();
  };
  try {
    await migrate(pool, resolve('migrations'), schema, throughVersion ? { throughVersion } : {});
    // Real authority rows, isolated fixtures only; no simulated identity evaluator.
    await pool.query(
      "INSERT INTO identity_tenants(id,name,status,kind) VALUES($1,'Governance','active','organization')",
      [tenantId]
    );
    for (const [id, account, role] of [
      [actorId, accountId, 'tenant_admin'],
      [targetId, targetAccountId, 'member']
    ]) {
      await pool.query('INSERT INTO identity_accounts(id) VALUES($1)', [account]);
      await pool.query(
        "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'Member','active','[]','unusable:test',now(),now())",
        [id, tenantId, `${id}@example.test`]
      );
      await pool.query(
        'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
        [id, account, tenantId]
      );
      await pool.query(
        'INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code=$2',
        [id, role]
      );
    }
    if (throughVersion) {
      // Prepare historical data with its actual old shape, not today's evidence writer.
      await pool.query(
        "INSERT INTO identity_tenant_roles(id,tenant_id,name,permission_template,status) VALUES($1,$2,'Model','model_admin','active')",
        [roleId, tenantId]
      );
    } else
      await service.defineTenantRole({
        actor,
        id: roleId,
        name: 'Model',
        permissionTemplate: 'model_admin'
      });
    const records = async () =>
      (await pool.query('SELECT * FROM identity_audit_log ORDER BY created_at,id')).rows;
    const deactivate = async () => {
      await pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [accountId]);
    };
    const invoke = (kind: 'replace' | 'define' | 'assign') => {
      if (kind === 'replace')
        return service.replaceUserRoles({
          actor,
          tenantId,
          userId: targetId,
          roles: ['api_admin']
        });
      if (kind === 'define')
        return service.defineTenantRole({
          actor,
          id: roleId,
          name: 'Changed',
          permissionTemplate: 'api_admin'
        });
      return service.assignTenantRole({ actor, userId: targetId, roleId, scope: 'tenant' });
    };
    return {
      pool,
      schema,
      service,
      audit,
      directory,
      actor,
      targetId,
      tenantId,
      roleId,
      gate,
      records,
      deactivate,
      invoke,
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}

describe.skipIf(!existsSync('.local/test-database.yaml'))(
  'current role governance authority in isolated PostgreSQL',
  () => {
    it.each(['roles', 'permissions'] as const)(
      'rejects inconsistent issuing %s instead of downgrading a new governance write to legacy',
      async (field) => {
        const w = await world();
        try {
          const before = await w.records();
          const read = w.directory.governanceAuthority.bind(w.directory);
          w.directory.governanceAuthority = async (...args) => {
            const evidence = await read(...args);
            if (field === 'roles') evidence.roles = [];
            else
              evidence.roles.forEach((role) => {
                role.permissions = [];
              });
            return evidence;
          };
          await expect(w.invoke('define')).rejects.toMatchObject({
            code: 'governance_evidence_mismatch'
          });
          expect(await w.records()).toEqual(before);
          expect(
            (await w.pool.query('SELECT name FROM identity_tenant_roles WHERE id=$1', [w.roleId]))
              .rows[0].name
          ).toBe('Model');
          w.directory.governanceAuthority = read;
          expect(await w.invoke('define')).toMatchObject({ status: 'recorded' });
        } finally {
          await w.close();
        }
      }
    );
    it('preserves the exact issuing binding chain and directory mapping without inventing an initial root', async () => {
      const w = await world();
      try {
        const first = await w.service.replaceUserRoles({
          actor: w.actor,
          tenantId: w.tenantId,
          userId: w.targetId,
          roles: ['tenant_admin']
        });
        const second = await w.service.replaceUserRoles({
          actor: { tenantId: w.tenantId, userId: w.targetId },
          tenantId: w.tenantId,
          userId: w.actor.userId,
          roles: ['tenant_admin']
        });
        const third = await w.invoke('define');
        if (
          first.status !== 'recorded' ||
          second.status !== 'recorded' ||
          third.status !== 'recorded'
        )
          throw new Error('Missing original receipt');
        const snapshots = await Promise.all(
          [first, second, third].map((r) =>
            w.audit.readGovernanceEvidence(postgresEngine(w.pool), r.basis)
          )
        );
        expect(snapshots[0]?.governance).toMatchObject({
          authority: { bindings: [{ status: 'incomplete', basis: [] }] }
        });
        expect(snapshots[1]?.governance).toMatchObject({
          authority: { bindings: [{ status: 'recorded', basis: [first.basis] }] }
        });
        expect(snapshots[2]?.governance).toMatchObject({
          authority: { bindings: [{ status: 'recorded', basis: [second.basis] }] }
        });
        const role = (await w.pool.query("SELECT id FROM identity_roles WHERE code='tenant_admin'"))
          .rows[0];
        const permission = (
          await w.pool.query("SELECT id,code FROM identity_permissions WHERE code='user.create'")
        ).rows[0];
        expect(snapshots[2]?.governance).toMatchObject({
          authority: {
            roles: [
              {
                id: role.id,
                code: 'tenant_admin',
                scope: 'tenant',
                permissions: expect.arrayContaining([permission])
              }
            ]
          }
        });
        await w.pool.query(
          'UPDATE identity_user_roles SET governance_basis=NULL WHERE user_id=$1',
          [w.actor.userId]
        );
        expect(await w.audit.readGovernanceEvidence(postgresEngine(w.pool), third.basis)).toEqual(
          snapshots[2]
        );
      } finally {
        await w.close();
      }
    });
    it.each(['replace', 'define', 'assign'] as const)(
      'refuses %s if the issuing receipt changes while effective codes stay the same',
      async (kind) => {
        const w = await world();
        try {
          await w.service.replaceUserRoles({
            actor: w.actor,
            tenantId: w.tenantId,
            userId: w.targetId,
            roles: ['tenant_admin']
          });
          await w.service.replaceUserRoles({
            actor: { userId: w.targetId, tenantId: w.tenantId },
            tenantId: w.tenantId,
            userId: w.actor.userId,
            roles: ['tenant_admin']
          });
          const before = await w.records();
          w.gate.afterAudit = async () => {
            await w.pool.query(
              'UPDATE identity_user_roles SET governance_basis=NULL WHERE user_id=$1',
              [w.actor.userId]
            );
          };
          await expect(w.invoke(kind)).rejects.toMatchObject({
            code: 'governance_authority_changed'
          });
          expect(await w.records()).toEqual(before);
          expect((await w.directory.effectiveAccess(w.tenantId, w.targetId)).roles).toEqual([
            'tenant_admin'
          ]);
          delete w.gate.afterAudit;
          expect(await w.invoke(kind)).toMatchObject({ status: 'recorded' });
        } finally {
          await w.close();
        }
      }
    );
    it.each(['replace', 'define', 'assign'] as const)(
      'refuses %s when the issuing role mapping changes without changing effective permissions',
      async (kind) => {
        const w = await world();
        try {
          await w.pool.query(
            "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='api_admin'",
            [w.actor.userId]
          );
          const before = await w.records();
          const access = await w.directory.effectiveAccess(w.tenantId, w.actor.userId);
          w.gate.afterAudit = async () => {
            await w.pool.query(
              "DELETE FROM identity_role_permissions WHERE role_id=(SELECT id FROM identity_roles WHERE code='tenant_admin') AND permission_id=(SELECT id FROM identity_permissions WHERE code='workspace.access')"
            );
          };
          await expect(w.invoke(kind)).rejects.toMatchObject({
            code: 'governance_authority_changed'
          });
          expect(await w.records()).toEqual(before);
          expect(await w.directory.effectiveAccess(w.tenantId, w.actor.userId)).toEqual(access);
          delete w.gate.afterAudit;
          expect(await w.invoke(kind)).toMatchObject({ status: 'recorded' });
        } finally {
          await w.close();
        }
      }
    );
    it('does not invent receipts when the formal migration upgrades historical bindings', async () => {
      const w = await world('0367');
      try {
        const before = (
          await w.pool.query(
            'SELECT user_id,role_id FROM identity_user_roles ORDER BY user_id,role_id'
          )
        ).rows;
        await migrateTestSchema(w.pool, w.schema);
        expect(
          (
            await w.pool.query(
              'SELECT user_id,role_id FROM identity_user_roles ORDER BY user_id,role_id'
            )
          ).rows
        ).toEqual(before);
        expect(
          (await w.pool.query('SELECT governance_basis FROM identity_user_roles')).rows.every(
            (r) => r.governance_basis === null
          )
        ).toBe(true);
        expect((await w.directory.governanceEvidence(w.tenantId, w.targetId))[0]).toMatchObject({
          status: 'incomplete',
          basis: []
        });
        expect(await w.records()).toHaveLength(0);
      } finally {
        await w.close();
      }
    });
    it('resolves only the current direct binding and invalidates receipts across replacement or import', async () => {
      const w = await world();
      try {
        const old = await w.invoke('replace');
        if (old.status !== 'recorded') throw new Error('Missing receipt');
        expect(await w.directory.governanceEvidence(w.tenantId, w.targetId)).toMatchObject([
          { kind: 'direct', roleCode: 'api_admin', status: 'recorded', basis: [old.basis] }
        ]);
        await w.pool.query(
          "UPDATE identity_user_roles SET role_id=(SELECT id FROM identity_roles WHERE code='member'),governance_basis=$2 WHERE user_id=$1",
          [w.targetId, old.basis]
        );
        expect(await w.directory.governanceEvidence(w.tenantId, w.targetId)).toMatchObject([
          { roleCode: 'member', status: 'incomplete', basis: [] }
        ]);
        expect(
          await w.audit.readGovernanceEvidence(postgresEngine(w.pool), old.basis)
        ).not.toBeNull();
        const next = await w.invoke('replace');
        if (next.status !== 'recorded') throw new Error('Missing receipt');
        expect(next.basis.id).not.toBe(old.basis.id);
        expect((await w.directory.governanceEvidence(w.tenantId, w.targetId))[0]?.basis).toEqual([
          next.basis
        ]);
        await w.pool.query('DELETE FROM identity_audit_log WHERE id=$1', [next.basis.id]);
        expect((await w.directory.governanceEvidence(w.tenantId, w.targetId))[0]).toMatchObject({
          status: 'incomplete',
          basis: []
        });
      } finally {
        await w.close();
      }
    });
    it('requires both current custom-role definition and assignment receipts', async () => {
      const w = await world();
      try {
        const assignment = await w.invoke('assign');
        if (assignment.status !== 'recorded') throw new Error('Missing receipt');
        const custom = async () =>
          (await w.directory.governanceEvidence(w.tenantId, w.targetId)).find(
            (r) => r.kind === 'tenant-role'
          );
        expect(await custom()).toMatchObject({ status: 'recorded', roleCode: 'model_admin' });
        expect((await custom())?.basis).toHaveLength(2);
        await w.pool.query(
          "UPDATE identity_tenant_roles SET permission_template='api_admin' WHERE id=$1",
          [w.roleId]
        );
        expect(await custom()).toMatchObject({
          status: 'incomplete',
          roleCode: 'api_admin',
          basis: [assignment.basis]
        });
        const definition = await w.invoke('define');
        if (definition.status !== 'recorded') throw new Error('Missing receipt');
        expect(await custom()).toMatchObject({
          status: 'recorded',
          basis: [assignment.basis, definition.basis]
        });
        await w.pool.query(
          "UPDATE identity_tenant_role_assignments SET scope='team' WHERE role_id=$1",
          [w.roleId]
        );
        expect(await custom()).toBeUndefined();
        await w.pool.query(
          "UPDATE identity_tenant_role_assignments SET scope='tenant' WHERE role_id=$1",
          [w.roleId]
        );
        expect(await custom()).toMatchObject({ status: 'incomplete', basis: [definition.basis] });
      } finally {
        await w.close();
      }
    });
    it('rejects a valid audit reference copied onto another subject with the same role code', async () => {
      const w = await world();
      try {
        const receipt = await w.service.replaceUserRoles({
          actor: w.actor,
          tenantId: w.tenantId,
          userId: w.targetId,
          roles: ['tenant_admin']
        });
        if (receipt.status !== 'recorded') throw new Error('Missing receipt');
        await w.pool.query('UPDATE identity_user_roles SET governance_basis=$2 WHERE user_id=$1', [
          w.actor.userId,
          receipt.basis
        ]);
        expect((await w.directory.governanceEvidence(w.tenantId, w.actor.userId))[0]).toMatchObject(
          { status: 'incomplete', basis: [] }
        );
      } finally {
        await w.close();
      }
    });
    it.each(['reference', 'source'] as const)(
      'rolls back role and audit writes when the binding %s changes during persistence',
      async (fault) => {
        const w = await world();
        try {
          const before = await w.records();
          const mutation =
            fault === 'reference'
              ? 'UPDATE identity_user_roles SET governance_basis=NULL WHERE user_id=NEW.user_id AND role_id=NEW.role_id;'
              : `UPDATE identity_audit_log SET payload=jsonb_set(payload,'{governance,actorRoles}','["member"]') WHERE id::text=NEW.governance_basis->>'id';`;
          await w.pool
            .query(`CREATE FUNCTION break_role_binding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          ${mutation}
          RETURN NEW; END $$`);
          await w.pool.query(
            'CREATE TRIGGER break_role_binding AFTER UPDATE OF governance_basis ON identity_user_roles FOR EACH ROW WHEN (NEW.governance_basis IS NOT NULL) EXECUTE FUNCTION break_role_binding()'
          );
          await expect(w.invoke('replace')).rejects.toThrow(
            fault === 'reference'
              ? 'identity_governance_binding_changed'
              : 'identity_governance_evidence_changed'
          );
          expect(await w.records()).toEqual(before);
          expect((await w.directory.effectiveAccess(w.tenantId, w.targetId)).roles).toEqual([
            'member'
          ]);
          await w.pool.query('DROP TRIGGER break_role_binding ON identity_user_roles');
          expect(await w.invoke('replace')).toMatchObject({ status: 'recorded' });
        } finally {
          await w.close();
        }
      }
    );
    it('does not move an existing custom role from another resource owner', async () => {
      const w = await world();
      try {
        const foreign = newEntityId();
        await w.pool.query(
          "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Other','organization')",
          [foreign]
        );
        await w.pool.query('UPDATE identity_tenant_roles SET tenant_id=$2 WHERE id=$1', [
          w.roleId,
          foreign
        ]);
        const before = await w.records();
        await expect(w.invoke('define')).rejects.toThrow('tenant_role_scope_mismatch');
        expect(
          (
            await w.pool.query('SELECT tenant_id FROM identity_tenant_roles WHERE id=$1', [
              w.roleId
            ])
          ).rows[0].tenant_id
        ).toBe(foreign);
        expect(await w.records()).toEqual(before);
      } finally {
        await w.close();
      }
    });
    it.each(['replace', 'define', 'assign'] as const)(
      'binds the current %s facts to their exact audit receipt',
      async (kind) => {
        const w = await world();
        try {
          const receipt = await w.invoke(kind);
          if (receipt.status !== 'recorded') throw new Error('Governance receipt missing');
          const rows =
            kind === 'replace'
              ? (
                  await w.pool.query(
                    "SELECT to_jsonb(r)->'governance_basis' AS basis FROM identity_user_roles r WHERE user_id=$1",
                    [w.targetId]
                  )
                ).rows
              : kind === 'define'
                ? (
                    await w.pool.query(
                      "SELECT to_jsonb(r)->'governance_basis' AS basis FROM identity_tenant_roles r WHERE id=$1",
                      [w.roleId]
                    )
                  ).rows
                : (
                    await w.pool.query(
                      "SELECT to_jsonb(r)->'governance_basis' AS basis FROM identity_tenant_role_assignments r WHERE tenant_id=$1 AND user_id=$2 AND role_id=$3",
                      [w.tenantId, w.targetId, w.roleId]
                    )
                  ).rows;
          expect(rows).toHaveLength(1);
          expect(rows[0].basis).toEqual(receipt.basis);
        } finally {
          await w.close();
        }
      }
    );
    it.each(['replace', 'define', 'assign'] as const)(
      'rejects %s when the account was disabled before the command',
      async (kind) => {
        const w = await world();
        try {
          const before = await w.records();
          await w.deactivate();
          await expect(w.invoke(kind)).rejects.toMatchObject({ code: 'subject_inactive' });
          expect(await w.records()).toEqual(before);
          expect((await w.directory.effectiveAccess(w.tenantId, w.targetId)).roles).toEqual([
            'member'
          ]);
        } finally {
          await w.close();
        }
      }
    );
    it.each(['replace', 'define', 'assign'] as const)(
      'rolls back %s and its audit if account authority changes during persistence',
      async (kind) => {
        const w = await world();
        try {
          const before = await w.records();
          w.gate.afterAudit = w.deactivate;
          await expect(w.invoke(kind)).rejects.toMatchObject({ code: 'subject_inactive' });
          expect(await w.records()).toEqual(before);
          expect((await w.directory.effectiveAccess(w.tenantId, w.targetId)).roles).toEqual([
            'member'
          ]);
          expect(
            (
              await w.pool.query(
                'SELECT name,permission_template FROM identity_tenant_roles WHERE id=$1',
                [w.roleId]
              )
            ).rows[0]
          ).toEqual({ name: 'Model', permission_template: 'model_admin' });
          expect(
            (await w.pool.query('SELECT * FROM identity_tenant_role_assignments')).rows
          ).toHaveLength(0);
        } finally {
          await w.close();
        }
      }
    );
    it('persists exact frozen commands and original governance observations without deriving new authority from history', async () => {
      const w = await world();
      try {
        const command = {
          actor: { ...w.actor },
          tenantId: w.tenantId,
          userId: w.targetId,
          roles: ['model_admin']
        };
        const pending = w.service.replaceUserRoles(command);
        command.roles[0] = 'tenant_admin';
        command.actor.userId = w.targetId;
        const receipt = await pending;
        expect(receipt).toMatchObject({
          status: 'recorded',
          basis: { authority: 'account', domain: 'identity' }
        });
        if (receipt.status !== 'recorded') throw new Error('Governance receipt missing');
        expect((await w.directory.effectiveAccess(w.tenantId, w.targetId)).roles).toEqual([
          'model_admin'
        ]);
        const record = (await w.records()).find((r) => r.action === 'identity.roles.replace')!;
        expect(receipt.basis.id).toBe(record.id);
        const snapshot = await w.audit.readGovernanceEvidence(
          postgresEngine(w.pool),
          receipt.basis
        );
        expect(snapshot).toMatchObject({
          action: 'identity.roles.replace',
          resourceId: w.targetId,
          command: { roles: ['model_admin'] }
        });
        for (const invalid of [
          { ...receipt.basis, revision: '2' },
          { ...receipt.basis, contentDigest: `sha256:${'0'.repeat(64)}` },
          { ...receipt.basis, scope: { ...receipt.basis.scope, userId: w.targetId } },
          { ...receipt.basis, scope: { ...receipt.basis.scope, tenantId: newEntityId() } }
        ])
          expect(await w.audit.readGovernanceEvidence(postgresEngine(w.pool), invalid)).toBeNull();
        expect(record.actor_user_id).toBe(w.actor.userId);
        expect(record.payload).toMatchObject({
          roles: ['model_admin'],
          governance: {
            schemaVersion: 1,
            policyVersion: 'identity-role-governance-v1',
            actorRoles: ['tenant_admin'],
            requiredPermission: null
          },
          resolvedRoles: [{ code: 'model_admin', scope: 'tenant' }]
        });
        expect(record.payload.resolvedRoles[0].id).toBe(
          (await w.directory.getRolesByCodes(['model_admin']))[0]!.id
        );
        await w.deactivate();
        await expect(w.invoke('replace')).rejects.toMatchObject({ code: 'subject_inactive' });
        expect((await w.records()).find((r) => r.id === record.id)).toEqual(record);
        expect(await w.audit.readGovernanceEvidence(postgresEngine(w.pool), receipt.basis)).toEqual(
          snapshot
        );
        await w.pool.query(
          "UPDATE identity_audit_log SET payload=jsonb_set(payload,'{governance,actorRoles}','[\"member\"]') WHERE id=$1",
          [record.id]
        );
        expect(
          await w.audit.readGovernanceEvidence(postgresEngine(w.pool), receipt.basis)
        ).toBeNull();
      } finally {
        await w.close();
      }
    });
    it.each(['define', 'assign'] as const)(
      'returns a committed %s receipt and recovers after audit failure',
      async (kind) => {
        const w = await world();
        try {
          const before = await w.records();
          w.gate.afterAudit = async () => {
            throw new Error('audit_commit_fault');
          };
          await expect(w.invoke(kind)).rejects.toThrow('audit_commit_fault');
          expect(await w.records()).toEqual(before);
          delete w.gate.afterAudit;
          const receipt = await w.invoke(kind);
          if (receipt.status !== 'recorded') throw new Error('Governance receipt missing');
          const client = await w.pool.connect();
          try {
            expect(
              await w.audit.readGovernanceEvidence(postgresTransactionEngine(client), receipt.basis)
            ).toMatchObject({
              action:
                kind === 'define' ? 'identity.tenant_role.define' : 'identity.tenant_role.assign',
              governance: { actorRoles: ['tenant_admin'], requiredPermission: 'user.create' }
            });
          } finally {
            client.release();
          }
          expect(await w.records()).toHaveLength(before.length + 1);
        } finally {
          await w.close();
        }
      }
    );
    it('does not return a committed receipt when the persisted audit differs from the command', async () => {
      const w = await world();
      try {
        const before = await w.records();
        await w.pool
          .query(`CREATE FUNCTION change_governance_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          UPDATE identity_audit_log SET payload=jsonb_set(payload,'{governance,actorRoles}','["member"]') WHERE id=NEW.id;
          RETURN NEW; END $$`);
        await w.pool.query(
          'CREATE TRIGGER change_governance_receipt AFTER INSERT ON identity_audit_log FOR EACH ROW EXECUTE FUNCTION change_governance_receipt()'
        );
        await expect(w.invoke('replace')).rejects.toThrow('identity_governance_evidence_changed');
        expect(await w.records()).toEqual(before);
        expect((await w.directory.effectiveAccess(w.tenantId, w.targetId)).roles).toEqual([
          'member'
        ]);
        await w.pool.query('DROP TRIGGER change_governance_receipt ON identity_audit_log');
        expect(await w.invoke('replace')).toMatchObject({ status: 'recorded' });
      } finally {
        await w.close();
      }
    });
  }
);

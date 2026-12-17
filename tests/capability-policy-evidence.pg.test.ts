import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  AccountIdentityService,
  LoginThrottle,
  authorizationSnapshotDigest
} from '@keeco/identity';
import {
  CapabilityPermissions,
  SystemCapabilityCatalog,
  readEnterpriseCapabilityPolicyEvidence
} from '@keeco/execution-plane';
import { canUseBoundResources } from '../packages/execution-plane/src/enterprise-tool-access.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'inherits the live resource grant at discovery and use, independently of historical tool policy',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Independent test database required');
    const schema = `policy_evidence_${randomBytes(6).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
    const accounts = new AccountIdentityService(pool, {
      sessionTtlMs: 600_000,
      rememberMeTtlMs: 600_000,
      throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60_000 })
    });
    try {
      await migrateTestSchema(pool, schema);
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

      const { run } = await evidenceFixture();
      run.status = 'running';
      run.createdAt = new Date();
      run.budget = { maxCalls: 5, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 };
      run.barrier = { active: false } as typeof run.barrier;
      run.tenantId = tenantId;
      const principal = {
        ...run.input.principal!,
        tenantId,
        subject: { kind: 'user' as const, id: memberId },
        accountAuthentication: auth
      };
      run.input.principal = principal;
      const ids = [
        'tools.load',
        'session.question',
        'agent.plan',
        'catalog.consult',
        'skill.read',
        'skills-admin.get_skill',
        'web.search',
        'web.fetch',
        'workspace.files.read',
        'workflow-authoring.create'
      ];
      run.binding = {
        ...run.binding!,
        principal,
        tools: ids.map((capability) => ({
          capability,
          capabilityVersion: '1.0.0',
          plugin: null,
          operations: []
        }))
      };
      const catalog = new SystemCapabilityCatalog();
      catalog.register(
        ids.map((name) => ({
          name,
          description: name,
          parameters: { type: 'object' },
          executionPin: { capability: name },
          sideEffect: 'none' as const
        }))
      );
      const permissions = new CapabilityPermissions(pool, catalog.list);
      const visible = () => permissions.discoverable(run, ids);
      const baseline = ['tools.load', 'session.question', 'agent.plan'];
      expect(await visible()).toEqual(new Set(baseline));
      const skillId = newEntityId();
      expect(
        await canUseBoundResources(pool, principal, [
          { kind: 'Skill', id: skillId, revisionId: newEntityId() }
        ])
      ).toBe(false);
      const original = run.binding;
      run.binding = {
        ...original,
        catalogCandidates: [{ kind: 'skill', id: skillId, digest: 'a'.repeat(64) }]
      };
      expect(await visible()).toEqual(new Set([...baseline, 'catalog.consult', 'skill.read']));
      expect(
        await permissions.offer(run, 'catalog.consult', {
          kind: 'skill',
          id: newEntityId(),
          task: 'review'
        })
      ).toBeNull();
      expect(
        (
          await permissions.offer(run, 'catalog.consult', {
            kind: 'skill',
            id: skillId,
            task: 'review'
          })
        )?.scope
      ).toMatchObject({
        recipient: { kind: 'skill', id: skillId, revision: 'a'.repeat(64) }
      });
      run.binding = original;
      const history = {
        schemaVersion: 1,
        tenantId,
        capability: 'web.search',
        revision: 1,
        allowUse: true,
        allowDelegation: true,
        allowPersistent: true,
        requireConfirmation: false,
        governance: {
          accountId: auth.accountId,
          memberId,
          permission: 'capability.policy.manage',
          permissionId: newEntityId(),
          roles: ['tenant_admin']
        }
      };
      const eventId = newEntityId();
      await pool.query(
        `INSERT INTO capability_enterprise_policy_events(id,tenant_id,capability,policy,revision,updated_by)
      VALUES($1,$2,'web.search',$3,1,$4)`,
        [eventId, tenantId, history, memberId]
      );
      expect(
        await readEnterpriseCapabilityPolicyEvidence(pool, {
          id: eventId,
          authority: 'account',
          domain: 'capability',
          scope: { tenantId, userId: memberId },
          revision: '1',
          contentDigest: authorizationSnapshotDigest(history)
        })
      ).toEqual(history);
      expect(await permissions.offer(run, 'web.search', {})).toBeNull();
      const grant = async () =>
        pool.query(
          `INSERT INTO enterprise_resource_grants(id,tenant_id,kind,resource_id,scope,subject_id,granted_by_account_id)
      VALUES($1,$2,'Plugin','websearch','tenant',$2,$3)`,
          [newEntityId(), tenantId, auth.accountId]
        );
      await grant();
      expect(await visible()).toEqual(new Set([...baseline, 'web.search', 'web.fetch']));
      const offer = (await permissions.offer(run, 'web.search', {}))!;
      expect(await permissions.allows(auth, offer, run)).toBe(true);
      await pool.query(
        'UPDATE enterprise_resource_grants SET revoked_at=now(),revoked_by_account_id=$2 WHERE tenant_id=$1',
        [tenantId, auth.accountId]
      );
      expect(await visible()).toEqual(new Set(baseline));
      expect(await permissions.allows(auth, offer, run)).toBe(false);
      await grant();
      expect(await permissions.allows(auth, offer, run)).toBe(false);
      expect(await permissions.offer(run, 'web.fetch', {})).not.toBeNull();
      await pool.query(
        "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE tenant_id=$1",
        [tenantId]
      );
      expect(await visible()).toEqual(new Set());
    } finally {
      accounts.close();
      await accounts.drain();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }
);

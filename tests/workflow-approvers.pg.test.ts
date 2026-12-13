import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { createPool } from '@keeco/storage';
import { registerWorkflowRoutes } from '../apps/api/src/workflows.js';
import { pgWorkflowHost } from '../apps/api/src/workflow-host-pg.js';
import {
  InMemoryAgentPlatformStore,
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  WorkflowDebugService,
  WorkflowAuthorizationModeController
} from '@keeco/agent-platform';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

(existsSync('.local/test-database.yaml') ? describe : describe.skip)(
  'workflow approver directory',
  () => {
    it('returns only active, linked, permitted members of the actor tenant and rechecks permission', async () => {
      const config = await loadConfig('.local/test-database.yaml');
      if (!config.database) throw new Error('Test database required');
      const schema = `wf_approvers_${randomBytes(8).toString('hex')}`;
      const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
      cleanup.push(async () => {
        await dropTestSchema(pool, schema);
        await pool.end();
      });
      await migrateTestSchema(pool, schema);
      const ownTenant = newEntityId(),
        foreignTenant = newEntityId(),
        caller = newEntityId();
      const users = new Map<string, string>();
      await pool.query(
        "INSERT INTO identity_tenants(id,name,status) VALUES ($1,'Own','active'),($2,'Foreign','active')",
        [ownTenant, foreignTenant]
      );
      for (const alias of ['allowed', 'denied', 'suspended', 'left', 'disabled', 'foreign']) {
        const id = newEntityId(),
          accountId = newEntityId();
        users.set(alias, id);
        const tenant = alias === 'foreign' ? foreignTenant : ownTenant;
        await pool.query(
          `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
        VALUES ($1,$2,$3,$5,$4,'[]','unused',now(),now())`,
          [
            id,
            tenant,
            `${alias}@example.test`,
            alias === 'suspended' ? 'suspended' : 'active',
            alias
          ]
        );
        await pool.query('INSERT INTO identity_accounts(id,status) VALUES ($1,$2)', [
          accountId,
          alias === 'disabled' ? 'disabled' : 'active'
        ]);
        await pool.query(
          `INSERT INTO identity_account_memberships(user_id,account_id,tenant_id,status,left_at)
        VALUES ($1,$5,$2,$3,$4) ON CONFLICT (user_id) DO UPDATE SET account_id=excluded.account_id,status=excluded.status,left_at=excluded.left_at`,
          [
            id,
            tenant,
            alias === 'left' ? 'left' : 'linked',
            alias === 'left' ? new Date() : null,
            accountId
          ]
        );
      }
      let callerAllowed = true;
      const app = Fastify();
      cleanup.push(() => app.close());
      const store = new InMemoryAgentPlatformStore();
      registerWorkflowRoutes(app, {
        ...pgWorkflowHost({ pool }),
        service: new WorkflowAuthoringService(store),
        lifecycle: new WorkflowLifecycleService(store),
        debug: new WorkflowDebugService(store),
        authorizationMode: new WorkflowAuthorizationModeController(),
        resolveActor: () => ({ tenantId: ownTenant, userId: caller, admin: false }),
        authorize: async (actor, permission) => {
          expect(actor.tenantId).toBe(ownTenant);
          expect(permission).toBe(actor.userId === caller ? 'agent.manage' : 'workspace.access');
          return actor.userId === caller ? callerAllowed : actor.userId !== users.get('denied');
        }
      });
      const response = await app.inject({
        url: '/api/v1/workflows/approvers?tenantId=' + foreignTenant
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        members: [
          {
            id: users.get('allowed'),
            email: 'allowed@example.test',
            displayName: 'allowed',
            status: 'active'
          }
        ]
      });
      callerAllowed = false;
      const refused = await app.inject({ url: '/api/v1/workflows/approvers' });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().members).toBeUndefined();
    });
  }
);

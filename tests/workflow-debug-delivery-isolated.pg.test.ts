import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import { PgWorkflowRuntime } from '@keeco/execution-plane';
import {
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  WorkflowDebugService,
  WorkflowAuthorizationModeController,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { registerWorkflowRoutes } from '../apps/api/src/workflows.js';
import { pgWorkflowHost } from '../apps/api/src/workflow-host-pg.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { definition, start, end, edge, ref } from './helpers/graph-driver-fixtures.js';
import { SqlModelCatalogStore } from '@keeco/model-gateway';

(existsSync('.local/test-database.yaml') ? it : it.skip)(
  'debug HTTP retries converge after real graph admission; conflicting input is refused',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Isolated TEST database required');
    const schema = `workflow_delivery_${randomBytes(6).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
    const app = Fastify();
    try {
      await migrate(pool, resolve('migrations'), schema);
      const actor = { tenantId: newEntityId(), userId: newEntityId(), admin: false };
      const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      });
      const authoring = new WorkflowAuthoringService(store);
      const debug = new WorkflowDebugService(store);
      const runtime = new PgWorkflowRuntime({
        pool,
        models: new SqlModelCatalogStore(postgresEngine(pool, { detached: true }), {
          preferences: { owner: 'account' }
        }),
        runs: new PgRunStore(pool),
        workerId: 'delivery-check',
        workspaceId: newEntityId()
      });
      registerWorkflowRoutes(app, {
        service: authoring,
        lifecycle: new WorkflowLifecycleService(store),
        debug,
        authorizationMode: new WorkflowAuthorizationModeController(),
        ...pgWorkflowHost({ pool, runtime }),
        resolveActor: () => actor,
        authorize: async () => false
      });
      // Pure data graph for queue admission only. No model, scripted reply or execution.
      const { workflow } = await authoring.createWorkflow({
        tenantId: actor.tenantId,
        actor: actor.userId,
        name: 'Delivery check',
        spec: definition([start(), end(ref('start.value'))], [edge('start', 'end')])
      });
      const { snapshot } = await debug.createDebugSnapshot({
        tenantId: actor.tenantId,
        workflowId: workflow.id,
        actor: actor.userId
      });
      const { revision } = await debug.compileDebugRuntimeRevision({
        tenantId: actor.tenantId,
        workflowId: workflow.id,
        snapshotId: snapshot.id,
        actor: actor.userId
      });
      const url =
        '/api/v1/workflows/debug-runtime-revisions/executions?workflowId=' +
        workflow.id +
        '&workflowDebugRuntimeRevisionId=' +
        revision.id;
      const requests = await Promise.all(
        Array.from({ length: 8 }, () =>
          app.inject({
            method: 'POST',
            url,
            payload: { deliveryKey: 'same-delivery', payload: 'input' }
          })
        )
      );
      expect(requests.filter((response) => response.statusCode === 201)).toHaveLength(1);
      expect(requests.filter((response) => response.statusCode === 200)).toHaveLength(7);
      const bodies = requests.map((response) => response.json());
      expect(bodies.filter((body) => body.created)).toHaveLength(1);
      expect(new Set(bodies.map((body) => body.executionId)).size).toBe(1);
      const executionId = bodies[0].executionId as string;
      const conflicting = await app.inject({
        method: 'POST',
        url,
        payload: { deliveryKey: 'same-delivery', payload: 'changed' }
      });
      expect(conflicting.statusCode, conflicting.body).toBe(409);
      expect(conflicting.json().error.code).toBe('workflow_execution_idempotency_conflict');
      expect(
        (await app.inject({ method: 'POST', url, payload: { deliveryKey: 123, payload: 'input' } }))
          .statusCode
      ).toBe(400);
      const invalidInput = await app.inject({
        method: 'POST',
        url,
        payload: { deliveryKey: 'bad-input', payload: { invalid: true } }
      });
      expect(invalidInput.statusCode, invalidInput.body).toBe(422);
      expect(invalidInput.json().error.code).toBe('workflow_input_invalid');
      const rows = await pool.query('SELECT id,input,status,agent_run_id FROM workflow_executions');
      expect(rows.rows).toEqual([
        { id: executionId, input: 'input', status: 'pending', agent_run_id: '' }
      ]);
      const observed = await runtime.observe(actor.tenantId, executionId);
      expect(observed?.execution.status).toBe('pending');
      expect(observed?.execution).not.toHaveProperty('input');
      expect(observed?.execution).not.toHaveProperty('deliveryKey');
      expect(observed?.execution).not.toHaveProperty('claimedBy');
      expect((await runtime.result(actor.tenantId, executionId))?.outputs).toEqual([]);
      expect(await runtime.requestCancel(actor.tenantId, executionId)).toBe(true);
      await runtime.pump();
      expect((await runtime.observe(actor.tenantId, executionId))?.execution.status).toBe(
        'cancelled'
      );
      expect(
        (await pool.query('SELECT count(*)::int AS count FROM agent_runs')).rows[0].count
      ).toBe(0);
    } finally {
      await app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  180000
);

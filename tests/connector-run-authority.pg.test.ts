import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { PgRunStore, buildExecutionBinding, type ExecutionPrincipal } from '@keeco/agent-runtime';
import { createConnectorRunAuthority } from '@keeco/execution-plane';
import type { AuthorizationRequest, OperationManifest } from '@keeco/contracts';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;

test('restores connector delegation from PostgreSQL through a separate connection pool and refuses an expired attempt', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated test database required');
  const schema = `connector_run_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
  const reader = createPool(database, () => {});
  try {
    await migrateTestSchema(pool, schema);
    const store = new PgRunStore(pool);
    const principal: ExecutionPrincipal = {
      tenantId: newEntityId(),
      workspaceId: 'default',
      subject: { kind: 'user', id: newEntityId() },
      source: 'http-session',
      delegatedBy: null,
      accountAuthentication: {
        kind: 'account-session',
        accountId: newEntityId(),
        sessionId: newEntityId()
      }
    };
    const operation: OperationManifest = {
      id: 'read',
      version: '1.0.0',
      title: 'Read',
      effect: 'none',
      requiredScopes: [],
      dataClasses: [],
      resourceType: 'fixture.resource',
      inputSchema: {},
      timeoutMs: 1000
    };
    const capability = 'connector.fixture.read';
    const budget = { maxCalls: 2, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 };
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      tools: [
        {
          capability,
          capabilityVersion: operation.version,
          plugin: null,
          operations: ['read'],
          connector: {
            connectorId: 'fixture',
            connectionId: null,
            unbound: true,
            ownerAccountId: null,
            visibility: 'personal',
            accountLabel: null,
            grantedOperations: ['read']
          }
        }
      ],
      skills: [],
      budget,
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const runId = newEntityId();
    const now = new Date();
    await store.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: [capability],
      budget,
      binding,
      principal,
      history: null,
      now
    });
    await store.advanceDriver(runId, 0, { status: 'running' }, now);
    await store.createCall({
      runId,
      callId: newEntityId(),
      kind: 'tool',
      capabilityId: capability,
      capabilityVersion: operation.version,
      input: {},
      idempotencyKey: newEntityId(),
      sideEffect: 'none',
      deadlineAt: new Date(now.getTime() + 30_000),
      now
    });
    const claim = await store.claimDispatch({ workerId: 'fixture', leaseTtlMs: 30_000, now });
    if (!claim) throw new Error('dispatch fixture unavailable');
    const connectionId = newEntityId();
    await store.bindRunConnection({
      runId,
      callId: claim.call.id,
      attemptId: claim.attempt.id,
      generation: claim.run.leaseGeneration,
      bindingDigest: binding.closureDigest,
      connectorId: 'fixture',
      selection: { kind: 'local', connectionId }
    });
    const reopened = new PgRunStore(reader);
    const authority = createConnectorRunAuthority({
      store: reopened,
      hostAuthority: 'account',
      proofActive: async () => true,
      operationOf: () => operation
    });
    const subject = await authority.principalOf(runId);
    if (!subject) throw new Error('sealed principal unavailable');
    const request: AuthorizationRequest = {
      principal: subject,
      action: 'connector.invoke',
      resource: {
        type: operation.resourceType,
        id: connectionId,
        scope: { tenantId: principal.tenantId, userId: principal.subject.id }
      },
      context: {
        capabilityId: capability,
        operation: operation.id,
        operationVersion: operation.version,
        callId: claim.call.id,
        attemptId: claim.attempt.id,
        generation: claim.run.leaseGeneration
      }
    };
    expect(await reopened.getAttempt(claim.attempt.id)).toMatchObject({
      runId,
      callId: claim.call.id,
      status: 'in-flight'
    });
    expect(await reopened.getAttempt(newEntityId())).toBeNull();
    expect(await authority.evaluator.evaluate(request)).toMatchObject({ effect: 'allow' });
    await pool.query("UPDATE agent_attempts SET lease_expires_at='2000-01-01' WHERE id=$1", [
      claim.attempt.id
    ]);
    expect(await authority.evaluator.evaluate(request)).toMatchObject({ effect: 'deny' });
    await store.cancelRun(runId, new Date());
    expect(await authority.principalOf(runId)).toBeNull();
  } finally {
    await reader.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 60_000);

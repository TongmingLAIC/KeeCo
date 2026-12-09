import { expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@keeco/cordis';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { AgentContextService } from '@keeco/agent-context';
import { buildExecutionBinding, PgRunStore } from '@keeco/agent-runtime';
import { pgSessionStore } from '@keeco/session';
import { composeExecutionWorker } from '@keeco/execution-plane';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

// Real isolated worker composition, Session and Run. No driver step or model is used.
it('mounts Office history validation in the standalone worker and retains rejection across restart', async () => {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('Independent test database required');
  const schema = `office_worker_${randomBytes(8).toString('hex')}`;
  const root = await mkdtemp(join(tmpdir(), 'keeco-office-worker-'));
  const database = { ...loaded.database, schema };
  const pool = createPool(database, () => {});
  const config = configSchema.parse({
    database,
    artifacts: null,
    identity: { cookieName: schema },
    logging: { level: 'silent' }
  });
  const contexts: AgentContextService[] = [];
  const addGuard = AgentContextService.prototype.addInputGuard;
  const capture = vi
    .spyOn(AgentContextService.prototype, 'addInputGuard')
    .mockImplementation(function (this: AgentContextService, ...args) {
      if (args[0].id === 'keeco.core-memory-input') contexts.push(this);
      return addGuard.apply(this, args);
    });
  let context = new Context();
  let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
  try {
    await migrateTestSchema(pool, schema);
    const tenantId = newEntityId(),
      workspaceId = newEntityId(),
      userId = newEntityId();
    const sessionId = newEntityId(),
      runId = newEntityId();
    const principal = {
      tenantId,
      workspaceId,
      subject: { kind: 'user' as const, id: userId },
      source: 'http-session' as const,
      delegatedBy: null
    };
    await pgSessionStore(pool).createSession({
      sessionId,
      tenantId,
      workspaceId,
      ownerType: 'human',
      ownerId: userId,
      title: 'Isolated Office worker input',
      now: new Date()
    });
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      tools: [
        { capability: 'office.use', capabilityVersion: '1.0.0', plugin: null, operations: [] }
      ],
      skills: [],
      budget: { maxCalls: 20, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
      compilerVersion: 'test/v1',
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null }
    });
    const input = {
      principal,
      prompt: 'Read original history',
      sessionContext: {
        sessionId,
        sourceInputSeq: 0,
        policyRevision: 0,
        digest: 'isolated',
        sections: []
      }
    };
    await pool.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind,session_id,session_stop_epoch,run_role)
      VALUES($1,$2,$3,'test',$1,$1,'running',$4,$5,'{}','{}',1,'{"active":false}','null',now(),now(),'harness',$6,0,'root')`,
      [runId, tenantId, workspaceId, input, binding, sessionId]
    );
    const request = {
      runId,
      principal,
      scope: { tenantId, workspaceId },
      sessionId,
      transcript: []
    };
    const guard = { id: 'keeco.office-history-input', version: '1' };
    const invalid = {
      ...input,
      sessionContext: {
        ...input.sessionContext,
        sections: [
          {
            role: 'notice',
            inputId: null,
            text: JSON.stringify({
              traceReference: 'isolated-office-trace',
              trace: { runId: newEntityId(), callId: 'tool:office', tool: 'office.use' }
            })
          }
        ]
      }
    };
    for (const restart of [false, true]) {
      if (restart) {
        await worker!.close();
        await context.fiber.dispose();
        context = new Context();
        contexts.length = 0;
      }
      worker = await composeExecutionWorker({ context, pool, config });
      expect(contexts).toHaveLength(1);
      const service = contexts[0]!;
      await pool.query('UPDATE agent_runs SET input=$2 WHERE id=$1', [runId, input]);
      expect(await service.validateInput(request)).toContainEqual(guard);
      await pool.query('UPDATE agent_runs SET input=$2 WHERE id=$1', [runId, invalid]);
      await expect(service.validateInput(request, [guard])).rejects.toThrow(
        'office_history_evidence_unverifiable'
      );
      await pool.query('UPDATE agent_runs SET input=$2 WHERE id=$1', [runId, input]);
      expect(await service.validateInput(request, [guard])).toContainEqual(guard);
      expect((await new PgRunStore(pool).getRun(runId))?.binding).toEqual(binding);
    }
  } finally {
    capture.mockRestore();
    await worker?.close();
    await context.fiber.dispose();
    await dropTestSchema(pool, schema);
    await pool.end();
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

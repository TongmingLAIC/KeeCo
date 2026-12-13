import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { buildExecutionBinding, PgRunStore } from '@keeco/agent-runtime';
import { pgSessionStore } from '@keeco/session';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

// Actual Web composition and isolated PostgreSQL. The ledger is seeded directly
// to test input validation, not model execution or submission admission.
it('mounts the Office history guard in the Web root and refuses an unverifiable original trace across restart', async () => {
  const world = await cloudCredentialWorld();
  try {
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
    await pgSessionStore(world.pool).createSession({
      sessionId,
      tenantId,
      workspaceId,
      ownerType: 'human',
      ownerId: userId,
      title: 'Isolated Office input',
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
    await world.pool.query(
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
    const store = new PgRunStore(world.pool);
    expect(await store.revalidateSessionRun(runId)).toEqual({ ok: true });
    const guard = { id: 'keeco.office-history-input', version: '1' };
    expect(await world.runtime.agentContext.validateInput(request)).toContainEqual(guard);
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
              trace: {
                runId: newEntityId(),
                callId: 'tool:office',
                tool: 'office.use'
              }
            })
          }
        ]
      }
    };
    await world.pool.query('UPDATE agent_runs SET input=$2 WHERE id=$1', [runId, invalid]);
    for (const restart of [false, true]) {
      if (restart) await world.restart();
      await expect(world.runtime.agentContext.validateInput(request, [guard])).rejects.toThrow(
        'office_history_evidence_unverifiable'
      );
    }
    await world.pool.query('UPDATE agent_runs SET input=$2 WHERE id=$1', [runId, input]);
    expect(await world.runtime.agentContext.validateInput(request, [guard])).toContainEqual(guard);
    expect((await store.getRun(runId))?.binding).toEqual(binding);
  } finally {
    await world.close();
  }
}, 120_000);

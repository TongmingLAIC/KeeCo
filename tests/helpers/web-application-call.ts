import { workManagementSpecs } from '@keeco/plugins/work-management';
import { z } from 'zod';
import { pgTransaction } from '@keeco/storage';
import { prepareToolInput, buildExecutionBinding, type RunRecord } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import type { Pool } from 'pg';
import type { FastifyInstance } from 'fastify';

/** Original server ledger facts for direct resource-owner tests, in their private schema. */
export async function bindWebTools(pool: Pool, run: RunRecord, capabilities: string[]) {
  const binding = buildExecutionBinding({
    principal: run.input.principal!,
    agent: null,
    model: null,
    tools: capabilities.map((capability) => ({
      capability,
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: [capability]
    })),
    skills: [],
    budget: { maxCalls: 100, maxAttemptsPerCall: 1, runDeadlineMs: 600000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  await pool.query('UPDATE agent_runs SET binding=$2,budget=$3,lease_generation=1 WHERE id=$1', [
    run.id,
    binding,
    binding.budget
  ]);
  Object.assign(run, { binding, leaseGeneration: 1 });
}

export async function dispatchWebTool(
  pool: Pool,
  run: RunRecord,
  capability: string,
  args: Record<string, unknown>,
  callId: string
) {
  const spec = workManagementSpecs.find((item) => item.id === capability);
  const admitted = prepareToolInput(
    { toolCallId: callId, name: capability, arguments: JSON.stringify(args) },
    1,
    spec ? z.toJSONSchema(spec.schema) : undefined
  );
  if (admitted.admission) throw new Error(admitted.admission.code);
  await pgTransaction(pool, async (client) => {
    const call = await client.query(
      `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,
     generation,attempt_count,side_effect,created_at,updated_at)
     VALUES($1,$2,$3,'tool','dispatched',$4,'1.0.0',$5,$1,1,1,'idempotent',now(),now()) ON CONFLICT(id) DO NOTHING`,
      [callId, run.id, newEntityId(), capability, admitted.input]
    );
    if (call.rowCount)
      await client.query(
        `INSERT INTO agent_attempts(id,call_id,run_id,generation,target_id,status,lease_expires_at,dispatched_at)
      VALUES($1,$2,$3,1,'native-agent-tools','in-flight',now()+interval '5 minutes',now())`,
        [newEntityId(), callId, run.id]
      );
  });
}

export async function allowWebApplication(
  pool: Pool,
  app: FastifyInstance,
  cookie: string,
  accountId: string,
  domain: 'sessions' | 'projects' | 'directory',
  capabilities: string[]
) {
  const headers = { cookie, host: 'localhost', origin: 'http://localhost' };
  if (domain === 'directory') {
    const added = await app.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/builtins/directory/install',
      headers,
      payload: {}
    });
    if (added.statusCode !== 200) throw new Error(added.body);
    const item = added.json();
    if (item.desiredState !== 'enabled') {
      const enabled = await app.inject({
        method: 'POST',
        url: `/api/v1/standard-plugins/installations/${item.id}/enable`,
        headers,
        payload: { expectedControlVersion: item.controlVersion }
      });
      if (enabled.statusCode !== 200) throw new Error(enabled.body);
    }
  } else {
    const response = await app.inject({ url: '/api/v1/' + domain, headers });
    if (response.statusCode !== 200) throw new Error(response.body);
  }
  const { rows } = await pool.query<{ id: string }>(
    `SELECT i.id FROM plugin_installations i
     JOIN plugin_packages p ON p.id=i.package_id AND p.tenant_id=i.tenant_id
     JOIN plugin_standard_revisions r ON r.id=p.id AND r.tenant_id=i.tenant_id
     WHERE p.package_key=$2 AND r.record->'owner'->>'kind'='account'
       AND r.record->'owner'->>'id'=$1 AND i.scope_kind='user'
       AND i.desired_state='enabled' AND i.observed_state='active'`,
    [accountId, `@keeco/plugins/${domain}`]
  );
  if (rows.length !== 1) throw new Error(`Expected one active ${domain} Bundle for this account`);
  for (const capability of capabilities)
    await pool.query(
      `INSERT INTO account_capability_settings(owner_id,executor_key,capability,revision,enabled,mode)
      VALUES($1,$2,$3,1,true,'allow')`,
      [accountId, 'application:' + rows[0]!.id, capability]
    );
}

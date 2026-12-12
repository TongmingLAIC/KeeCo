import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { pgSessionStore } from '@keeco/session';
import { memoryCallPlugin } from '@keeco/execution-plane';
import { sealModelDispatchInput } from '@keeco/harness';
import { memoryMaterialDigest } from '@keeco/plugins/memory';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'reads durable PG call inputs through the same service and enforces current membership',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Isolated test database required');
    const schema = `memory_calls_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const ctx = new Context();
    let fiber: { dispose(): Promise<unknown> } | undefined;
    try {
      await migrateTestSchema(pool, schema);
      const tenantId = newEntityId(),
        userId = newEntityId(),
        sessionId = newEntityId(),
        runId = newEntityId(),
        callId = newEntityId(),
        workspaceId = newEntityId();
      const sessions = pgSessionStore(pool);
      await sessions.createSession({
        sessionId,
        tenantId,
        workspaceId,
        ownerType: 'human',
        ownerId: userId,
        title: '记忆记录',
        now: new Date()
      });
      const itemId = `native-call:${runId}:${callId}`;
      await sessions.foldItemEvent({ tenantId }, sessionId, {
        itemId,
        kind: 'call',
        parentItemId: null,
        audience: 'members',
        throughSeq: 1,
        payload: { kind: 'model', runId, callId, sourceInputSeq: 1 },
        now: new Date()
      });
      await pool.query(
        `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind,session_id)
      VALUES($1,$2,$3,'fixture',$1,$1,'succeeded',$4,'{}','{}',0,'{}','{}',now(),now(),'harness',$5)`,
        [
          runId,
          tenantId,
          workspaceId,
          JSON.stringify({
            principal: { subject: { kind: 'user', id: userId } },
            sessionContext: { sessionId, sourceInputSeq: 1 }
          }),
          sessionId
        ]
      );
      const text = '封存的 PostgreSQL 记忆';
      const content = JSON.stringify({
        format: 'keeco.resource-memory.v1',
        scope: { kind: 'resource', tenantId, userId, sessionId },
        trust: 'reference',
        materials: [
          {
            source: {
              provider: 'fixture.memory',
              resourceType: 'personal',
              id: newEntityId(),
              part: 'body',
              revision: '7',
              digest: memoryMaterialDigest(text)
            },
            label: '个人记忆',
            visibility: 'private',
            form: 'original',
            mediaType: 'text/plain',
            text
          }
        ]
      });
      const input = {
        ...sealModelDispatchInput({
          contextEvidence: [
            {
              kind: 'keeco.references',
              value: {
                references: [
                  { id: 'keeco.core-memory', digest: memoryMaterialDigest(content), content }
                ]
              }
            }
          ]
        }),
        entry: {
          version: 'native-model-entry-v1',
          phase: 'entered',
          attempts: 1,
          priorAttempts: []
        }
      };
      await pool.query(
        `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,kind,provider_or_tool,dispatch_state,intent,receipt) VALUES($1,$2,$3,'model','fixture','completed',$4,'{"outcome":"succeeded"}')`,
        [runId, callId, newEntityId(), JSON.stringify(input)]
      );
      let granted = true;
      fiber = ctx.plugin(
        memoryCallPlugin({
          sessions,
          runs: new PgRunStore(pool),
          ledger: new PgRunLedgerPort(pool),
          memory: () => ({
            readMaterials: async () => {
              throw new Error('must not rebuild');
            },
            authorizeHistory: async () => granted
          })
        })
      );
      await fiber;
      const read = () => ctx.get('memoryCalls')!.read({ tenantId, userId }, sessionId, itemId);
      expect(await read()).toMatchObject({
        state: 'entered',
        outcome: 'succeeded',
        materials: [{ text, source: { revision: '7' }, reason: 'unrecorded' }]
      });
      granted = false;
      expect(await read()).toMatchObject({ restricted: true, materials: [] });
      await pool.query("UPDATE session_memberships SET status='removed' WHERE session_id=$1", [
        sessionId
      ]);
      await expect(read()).rejects.toThrow('memory_call_denied');
      await fiber.dispose();
    } finally {
      try {
        await fiber?.dispose();
      } finally {
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
        }
      }
    }
  },
  60_000
);

import { recordedResultKind } from './helpers/recorded-results.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  PgRunStore,
  historyContentDigest,
  sessionToolEvidence,
  type RunHistorySource
} from '@keeco/agent-runtime';
import { pgSessionStore } from '@keeco/session';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import {
  SessionModelMessages,
  SqlSessionMessageEvidenceSource,
  SessionEvidenceReader,
  coreMemoryHistoryAuthority,
  recordedHistoryAuthorizer
} from '@keeco/execution-plane';
import { memoryMaterialDigest, type ResourceMemoryMaterials } from '@keeco/memory';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'traces legacy and native memory copies through real PG Session and Run owners',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Missing test database');
    const schema = `memory_lineage_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const sessions = pgSessionStore(pool);
      await sessions.createSession({
        sessionId: 'session',
        tenantId: 'tenant',
        workspaceId: 'workspace',
        ownerType: 'human',
        ownerId: 'owner',
        title: '',
        now: new Date()
      });
      const principal = {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        subject: { kind: 'user' as const, id: 'owner' },
        source: 'http-session' as const,
        delegatedBy: null
      };
      const sessionContext = {
        sessionId: 'session',
        sourceInputSeq: 0,
        policyRevision: 0,
        digest: 'sealed',
        sections: []
      };
      const binding = {
        principal,
        tools: [{ capability: 'memory.read' }, { capability: 'agent.result' }]
      } as unknown as NonNullable<RunHistorySource['binding']>;
      const materials: ResourceMemoryMaterials = {
        format: 'keeco.resource-memory.v1',
        scope: { kind: 'resource', tenantId: 'tenant', userId: 'owner', sessionId: 'session' },
        trust: 'reference',
        materials: [
          {
            source: {
              provider: 'replacement',
              resourceType: 'user',
              id: 'owner',
              part: 'text',
              revision: '1',
              digest: memoryMaterialDigest('完整 😀  ')
            },
            label: 'memory',
            text: '完整 😀  ',
            visibility: 'resource',
            form: 'original',
            mediaType: 'text/plain'
          }
        ]
      };
      let allowed = true;
      const memory = {
        async readMaterials() {
          if (!allowed) throw new Error('memory_revoked');
          return materials;
        }
      };
      const runs = new PgRunStore(pool);
      const messages = new SessionModelMessages(
        new SqlSessionMessageEvidenceSource(postgresEngine(pool)),
        new PgRunLedgerPort(pool, { leaseMs: 30000 }),
        sessions
      );
      const reader: SessionEvidenceReader = new SessionEvidenceReader({
        store: sessions,
        messages,
        authorizeSources: recordedHistoryAuthorizer(
          [
            {
              owner: recordedResultKind('memory'),
              history: coreMemoryHistoryAuthority(() => memory)
            }
          ],
          { runs, reader: () => reader }
        )
      });
      for (const native of [false, true]) {
        allowed = true;
        const runId = native ? 'native' : 'legacy';
        await pool.query(
          `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,run_role,execution_kind) VALUES($1,'tenant','workspace','test',$1,$1,'succeeded',$2,$3,'{}','{}',1,'null','null',now(),now(),'session','root',$4)`,
          [runId, { principal, sessionContext }, binding, native ? 'harness' : 'legacy']
        );
        const rootId = `${native ? 'tool:' : ''}${runId}-source`;
        const copyId = `${native ? 'tool:' : ''}${runId}-copy`;
        const add = async (
          callId: string,
          tool: string,
          args: Record<string, unknown>,
          value: Record<string, unknown>
        ) => {
          if (native)
            await pool.query(
              `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,intent_recorded_at,receipt_recorded_at,intent,receipt) VALUES($1,$2,$2,$3,'tool','completed',now(),now(),$4,$5)`,
              [
                runId,
                callId,
                tool,
                { arguments: args },
                {
                  outcome: 'succeeded',
                  result: {
                    value,
                    isError: false,
                    content: [{ type: 'text', text: JSON.stringify(value) }]
                  }
                }
              ]
            );
          else
            await pool.query(
              `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at) VALUES($1,$2,'task','tool','succeeded',$3,'1',$4,$1,1,'none',$5,now(),now())`,
              [
                callId,
                runId,
                tool,
                { toolCallId: callId, rawArguments: JSON.stringify(args) },
                value
              ]
            );
          const itemId = native ? `native-call:${runId}:${callId}` : `call:${callId}`;
          await sessions.foldItemEvent({ tenantId: 'tenant' }, 'session', {
            itemId,
            kind: 'call',
            parentItemId: null,
            audience: 'members',
            throughSeq: 1,
            payload: { kind: 'tool', runId, callId, tool, sourceInputSeq: 1 },
            now: new Date()
          });
          return itemId;
        };
        await add(rootId, 'memory.read', {}, { text: JSON.stringify(materials) });
        const root = (await runs.readToolEvidence(runId, rootId))!;
        const value = {
          callId: rootId,
          tool: 'memory.read',
          part: 'result',
          contentDigest: historyContentDigest(root.result.content),
          encoding: root.result.encoding,
          rangeUnit: 'utf16-code-units',
          offset: 0,
          content: root.result.content.slice(0, 8),
          totalCharacters: root.result.content.length,
          nextOffset: 8
        };
        const itemId = await add(
          copyId,
          'agent.result',
          { callId: rootId, maxCharacters: 8 },
          value
        );
        const trace = await messages.getCall('tenant', 'session', runId, copyId);
        const section = {
          role: 'notice' as const,
          inputId: null,
          text: JSON.stringify({ traceReference: itemId, trace, truncated: false })
        };
        const current: RunHistorySource = {
          id: 'current',
          tenantId: 'tenant',
          workspaceId: 'workspace',
          binding,
          input: { principal, sessionContext: { ...sessionContext, sections: [section] } }
        };
        const evidence = sessionToolEvidence([section])[0]!;
        expect(
          await reader.readMany(current, [
            { reference: evidence.reference, digest: evidence.digest }
          ])
        ).toEqual([evidence]);
        allowed = false;
        await expect(
          reader.readMany(current, [{ reference: evidence.reference, digest: evidence.digest }])
        ).rejects.toThrow('memory_revoked');
      }
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }
);

import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  SessionItemProjection,
  SessionContextService,
  PgSessionAdmission,
  pgSessionStore
} from '@keeco/session';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { SessionModelMessages, SqlSessionMessageEvidenceSource } from '@keeco/execution-plane';
import { hydratePgSessionItems } from '../apps/api/src/session-item-hydration.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');

it.skipIf(!existsSync(configPath))(
  'recovers public text and summaries from legacy receipts within the authorized session',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing test database');
    const schema = `session_messages_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const store = pgSessionStore(pool);
      const scope = { tenantId: 'tenant' };
      await store.createSession({
        ...scope,
        sessionId: 'session',
        workspaceId: 'ws',
        ownerType: 'human',
        ownerId: 'owner',
        title: '',
        now: new Date()
      });
      for (const [sessionId, tenantId] of [
        ['other-session', 'tenant'],
        ['foreign-session', 'other']
      ] as const) {
        await store.createSession({
          tenantId,
          sessionId,
          workspaceId: 'ws',
          ownerType: 'human',
          ownerId: 'owner',
          title: '',
          now: new Date()
        });
      }
      for (const [id, tenant, session, role, content] of [
        ['reply', 'tenant', 'session', 'root', '实际正文'],
        ['reasoning', 'tenant', 'session', 'continuation', ''],
        ['summary', 'tenant', 'session', 'continuation', ''],
        ['child', 'tenant', 'session', 'child', '子任务正文'],
        ['foreign', 'other', 'foreign-session', 'root', '其他租户'],
        ['unrelated', 'tenant', 'other-session', 'root', '其他会话']
      ]) {
        await pool.query(
          `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
        idempotency_digest, status, input, budget, usage, lease_generation, barrier, driver_state,
        created_at, updated_at, session_id, run_role)
        VALUES ($1,$2,'ws','test',$1,$1,'succeeded',$3,'{}','{}',1,'null','null',now(),now(),$4,$5)`,
          [id, tenant, { sessionContext: { sourceInputSeq: 1 } }, session, role]
        );
        await pool.query(
          `INSERT INTO agent_calls (id,run_id,task_id,kind,status,capability_id,capability_version,
        input,idempotency_key,generation,side_effect,result,created_at,updated_at)
        VALUES ($1,$1,'task','model','succeeded','model.generate','1','{}',$1,1,'none',$2,now(),now())`,
          [
            id,
            {
              content,
              reasoning: `已保存的思考:${id}`,
              ...(id === 'summary'
                ? {
                    reasoningSummary: '先核对可用资料。',
                    toolCalls: [{ id: 'lookup', name: 'tools.load', arguments: '{}' }]
                  }
                : {})
            }
          ]
        );
      }
      const messages = new SessionModelMessages(
        new SqlSessionMessageEvidenceSource(postgresEngine(pool)),
        { loadCorrelations: async () => [] },
        store
      );
      await messages.reconcile(scope, 'session');
      await messages.reconcile(scope, 'session');
      await new SessionItemProjection({ store }).advance(scope, 'session');
      const items = await store.listItems(scope, 'session');
      expect(items.map((item) => item.itemId).sort()).toEqual([
        'message:reply:reply',
        'message:summary:summary'
      ]);
      expect(await store.listItems(scope, 'session', { itemIds: [] })).toEqual([]);
      expect(
        (await store.listItems(scope, 'session', { itemIds: ['message:reply:reply'] })).map(
          (item) => item.itemId
        )
      ).toEqual(['message:reply:reply']);
      expect(
        await store.listItems({ tenantId: 'other' }, 'session', {
          itemIds: ['message:reply:reply']
        })
      ).toEqual([]);
      expect(
        await store.listItems(scope, 'other-session', { itemIds: ['message:reply:reply'] })
      ).toEqual([]);
      const events = await store.listEvents(scope, 'session', { afterSeq: -1 });
      expect(
        events.events
          .filter((event) => event.type === 'agent.message.committed')
          .map((event) => event.itemId)
          .sort()
      ).toEqual(['message:reply:reply', 'message:summary:summary']);
      expect(JSON.stringify(events)).not.toMatch(/已保存的思考|先核对可用资料/);
      expect(await messages.getMessage('tenant', 'session', 'reply', 'reply')).toBe('实际正文');
      expect(await messages.getMessage('tenant', 'session', 'child', 'child')).toBeNull();
      expect(await messages.getMessage('tenant', 'session', 'foreign', 'foreign')).toBeNull();
      const savedDocument = {
        documentId: 'office-actual-document',
        sourceName: '实际保存.pptx',
        version: 4,
        format: 'pptx',
        digest: 'a'.repeat(64),
        metadata: { text: '实际文档正文'.repeat(10_000) + '完整结尾' }
      };
      for (const status of ['succeeded', 'failed', 'canceled', 'dispatched', 'unknown']) {
        await pool.query(
          `INSERT INTO agent_calls (id,run_id,task_id,kind,status,capability_id,capability_version,
          input,idempotency_key,generation,side_effect,result,created_at,updated_at)
          VALUES ($1,'reply','task','tool',$2,'office.use','1','{}',$1,1,'none',$3,now(),now())`,
          [`office-${status}`, status, savedDocument]
        );
      }
      const successful = await messages.getCall('tenant', 'session', 'reply', 'office-succeeded');
      expect(successful).toMatchObject({
        tool: 'office.use',
        outcome: 'succeeded',
        result: savedDocument
      });
      expect(await messages.getCall('tenant', 'session', 'reply', 'office-canceled')).toMatchObject(
        { outcome: 'cancelled' }
      );
      expect(await messages.getCall('tenant', 'session', 'reply', 'office-failed')).toMatchObject({
        outcome: 'failed'
      });
      for (const callId of ['reply', 'office-dispatched', 'office-unknown'])
        expect(await messages.getCall('tenant', 'session', 'reply', callId)).toBeNull();
      expect(
        await messages.getCall('tenant', 'other-session', 'reply', 'office-succeeded')
      ).toBeNull();
      expect(await messages.getCall('other', 'session', 'reply', 'office-succeeded')).toBeNull();
      expect(await messages.getCall('tenant', 'session', 'child', 'child')).toBeNull();
      const fenced = new SessionModelMessages(
        new SqlSessionMessageEvidenceSource(postgresEngine(pool)),
        {
          loadCorrelations: async () => [
            {
              runId: 'reply',
              callId: 'office-succeeded',
              attemptId: 'current-attempt',
              kind: 'tool',
              providerOrTool: 'office.use',
              dispatchState: 'in-flight'
            }
          ]
        },
        store
      );
      expect(await fenced.getCall('tenant', 'session', 'reply', 'office-succeeded')).toBeNull();
      const ledger = new PgRunLedgerPort(pool, { leaseMs: 30_000 });
      for (const id of ['native-one', 'native-two']) {
        await pool.query(
          `INSERT INTO agent_call_correlations(runtime_call_id,call_id,run_id,attempt_id,kind,provider_or_tool,dispatch_state,intent,receipt,receipt_recorded_at)
          VALUES ($1,$1,'reply',$1,'tool','read','completed',$2,$3,now())`,
          [id, { arguments: { id } }, { outcome: 'succeeded', result: { text: id } }]
        );
      }
      expect(
        (await ledger.loadCorrelations('reply', ['native-one'])).map((entry) => entry.callId)
      ).toEqual(['native-one']);
      expect(await ledger.loadCorrelations('reply', [])).toEqual([]);
      expect(await ledger.loadCorrelations('foreign', ['native-one'])).toEqual([]);
      const targeted = new SessionModelMessages(
        new SqlSessionMessageEvidenceSource(postgresEngine(pool)),
        ledger,
        store
      ).createContextReader('tenant', 'session', [
        { runId: 'reply', callId: 'native-one' },
        { runId: 'reply', callId: 'office-succeeded' }
      ]);
      expect(await targeted.getCall('reply', 'native-one')).toMatchObject({
        result: { text: 'native-one' }
      });
      expect(await targeted.getCall('reply', 'office-succeeded')).toMatchObject({
        result: savedDocument
      });
      expect(await targeted.getCall('reply', 'native-two')).toBeNull();
      expect(await targeted.getCall('reply', 'office-failed')).toBeNull();
      await store.appendEvents(scope, 'session', [
        {
          eventId: 'office-receipt',
          type: 'call.updated',
          source: { kind: 'run', id: 'reply', eventId: 'office-receipt' },
          actor: { type: 'service', id: 'projection' },
          itemId: 'call:office-succeeded',
          payload: {
            runId: 'reply',
            callId: 'office-succeeded',
            kind: 'tool',
            status: 'succeeded',
            sourceInputSeq: 1
          },
          occurredAt: new Date()
        }
      ]);
      await new SessionItemProjection({ store }).advance(scope, 'session');
      const context = new SessionContextService({
        recordedResults: recordedResultFacts,
        store,
        admission: new PgSessionAdmission(pool),
        runs: {
          getRun: async () => null,
          createContextReader: (...args) => messages.createContextReader(...args),
          getMessage: (...args) => messages.getMessage(...args),
          getCall: (...args) => messages.getCall(...args)
        }
      });
      const snapshot = await context.buildSnapshot(scope, 'session');
      const trace = snapshot.sections.find(
        (section) => section.sourceItemId === 'call:office-succeeded'
      );
      expect(JSON.parse(trace!.text)).toMatchObject({
        truncated: false,
        documentReference: {
          documentId: savedDocument.documentId,
          sourceName: savedDocument.sourceName,
          version: savedDocument.version,
          digest: savedDocument.digest
        }
      });
      expect(JSON.parse(trace!.text).trace.result).toEqual(savedDocument);
      const restricted = await context.buildSnapshot(scope, 'session', { historyFromInputSeq: 2 });
      expect(
        restricted.sections.some((section) => section.sourceItemId === 'call:office-succeeded')
      ).toBe(false);
      // Only a terminal control receipt is missing; earlier model replies are already projected.
      for (const [id, capability, concludesTurn, outcome] of [
        ['finish', 'agent.finish', true, 'succeeded'],
        ['lookalike', 'plugin.finish', true, 'succeeded'],
        ['old-finish', 'agent.finish', false, 'succeeded'],
        ['failed-finish', 'agent.finish', true, 'failed']
      ] as const) {
        await pool.query(
          `INSERT INTO agent_call_correlations(call_id,run_id,attempt_id,kind,provider_or_tool,dispatch_state,intent,receipt,receipt_recorded_at)
          VALUES ($1,'reply',$1,'tool',$2,'completed',$3,$4,now())`,
          [
            id,
            capability,
            {
              arguments: {},
              schemaDigest: 'test-finalization',
              sideEffect: 'none',
              executionPin: { capability }
            },
            {
              outcome,
              result: {
                isError: outcome !== 'succeeded',
                concludesTurn,
                value: { status: 'completed', summary: '最终核验结果' }
              }
            }
          ]
        );
      }
      const recovered = new SessionModelMessages(
        new SqlSessionMessageEvidenceSource(postgresEngine(pool)),
        ledger,
        store
      );
      await recovered.reconcile(scope, 'session');
      await recovered.reconcile(scope, 'session');
      await new SessionItemProjection({ store }).advance(scope, 'session');
      expect(
        (await store.listItems(scope, 'session'))
          .map((item) => item.itemId)
          .filter((id) => id.includes('finish'))
      ).toEqual(['message:reply:finish']);
      expect(await recovered.getMessage('tenant', 'session', 'reply', 'finish')).toBe(
        '最终核验结果'
      );
      const hydrated = await hydratePgSessionItems(
        pool,
        scope,
        await store.listItems(scope, 'session'),
        {
          admission: new PgSessionAdmission(pool),
          resources: { getSurface: async () => null }
        }
      );
      expect(
        hydrated.find((item) => item.itemId === 'message:reply:finish')?.payload
      ).toMatchObject({ text: '最终核验结果', status: 'succeeded' });
      expect(
        hydrated.find((item) => item.itemId === 'message:summary:summary')?.payload
      ).toMatchObject({ text: '', reasoningSummary: '先核对可用资料。', reasoning: '' });
      expect(await recovered.getMessage('other', 'session', 'reply', 'finish')).toBeNull();
      expect(await recovered.getMessage('tenant', 'other-session', 'reply', 'finish')).toBeNull();
      for (const id of ['lookalike', 'old-finish', 'failed-finish'])
        expect(await recovered.getMessage('tenant', 'session', 'reply', id)).toBeNull();
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60_000
);

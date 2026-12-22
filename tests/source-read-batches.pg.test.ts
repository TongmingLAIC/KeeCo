import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
import { testDocumentContent } from './helpers/document-content.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, postgresEngine } from '@keeco/storage';
import { pgSessionStore } from '@keeco/session';
import { SqlDocumentStore, documentDigest } from '@keeco/document';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { SessionModelMessages, SqlSessionMessageEvidenceSource } from '@keeco/execution-plane';

const configPath = resolve('.local/test-database.yaml');

it.skipIf(!existsSync(configPath))(
  'batch reads match single reads with exact source scope and fresh receipts in PostgreSQL',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing test database');
    const schema = `source_batches_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const store = pgSessionStore(pool);
      for (const [sessionId, tenantId] of [
        ['session', 'tenant'],
        ['other-session', 'tenant'],
        ['foreign-session', 'other']
      ]) {
        await store.createSession({
          tenantId: tenantId!,
          sessionId: sessionId!,
          workspaceId: 'ws',
          ownerType: 'human',
          ownerId: 'owner',
          title: '',
          now: new Date()
        });
      }
      const selected = [];
      for (const [id, tenant, session, role] of [
        ...Array.from({ length: 20 }, (_, i) => [`run-${i}`, 'tenant', 'session', 'root']),
        ['child', 'tenant', 'session', 'child'],
        ['foreign', 'other', 'foreign-session', 'root'],
        ['unrelated', 'tenant', 'other-session', 'root']
      ]) {
        await pool.query(
          `INSERT INTO agent_runs (id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,session_id,run_role)
        VALUES ($1,$2,'ws','test',$1,$1,'succeeded','{}','{}','{}',1,'null','null',now(),now(),$3,$4)`,
          [id, tenant, session, role]
        );
        await pool.query(
          `INSERT INTO agent_calls (id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at)
        VALUES ($1,$2,'task','tool','succeeded','tool','1',$3,$1,1,'none',$4,now(),now())`,
          [
            `call-${id}`,
            id,
            {
              toolCallId: `provider-${id}`,
              rawArguments: '{"exact":true}',
              unrelated: 'OMIT'.repeat(1000)
            },
            { source: id }
          ]
        );
        selected.push({ runId: id!, callId: `call-${id}` });
      }
      // Same native call identity in two Runs must never become a cross-product lookup.
      for (const runId of ['run-0', 'run-1']) {
        await pool.query(
          `INSERT INTO agent_call_correlations (run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,intent_recorded_at,receipt_recorded_at,receipt)
        VALUES ($1,'shared','attempt','tool','tool','completed',now(),now(),$2)`,
          [runId, { outcome: 'succeeded', result: { source: runId } }]
        );
      }
      await pool.query(`INSERT INTO agent_call_correlations (run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,intent_recorded_at)
      VALUES ('run-0','call-run-0','active','tool','tool','in-flight',now())`);
      const ledger = new PgRunLedgerPort(pool, { leaseMs: 30_000 });
      const messages = new SessionModelMessages(
        new SqlSessionMessageEvidenceSource(postgresEngine(pool)),
        ledger,
        store
      );
      const legacy = new SessionModelMessages(
        new SqlSessionMessageEvidenceSource(postgresEngine(pool)),
        { loadCorrelations: ledger.loadCorrelations.bind(ledger) },
        store
      );
      const query = vi.spyOn(pool, 'query');
      const reader = messages.createContextReader('tenant', 'session', [...selected, selected[1]!]);
      const batched = await Promise.all(
        selected.map(({ runId, callId }) => reader.getCall(runId, callId))
      );
      expect(query).toHaveBeenCalledTimes(3);
      expect(batched[0]).toBeNull(); // Active native intent overrides the old legacy success.
      expect(batched.slice(20)).toEqual([null, null, null]);
      const single = legacy.createContextReader('tenant', 'session', selected);
      expect(batched).toEqual(
        await Promise.all(selected.map(({ runId, callId }) => single.getCall(runId, callId)))
      );
      expect(
        await ledger.loadCorrelationsBatch([
          { runId: 'run-0', callId: 'shared' },
          { runId: 'run-1', callId: 'missing' }
        ])
      ).toEqual(await ledger.loadCorrelations('run-0', ['shared']));
      query.mockClear();
      expect(await ledger.loadCorrelationsBatch([])).toEqual([]);
      expect(
        await messages.createContextReader('tenant', 'session', []).getCall('run-1', 'call-run-1')
      ).toBeNull();
      expect(query).not.toHaveBeenCalled();
      await pool.query("UPDATE agent_calls SET result=$1 WHERE id='call-run-1'", [
        { source: 'new' }
      ]);
      expect(
        await messages
          .createContextReader('tenant', 'session', selected)
          .getCall('run-1', 'call-run-1')
      ).toMatchObject({ result: { source: 'new' } });
      expect(
        await messages
          .createContextReader('other', 'session', selected)
          .getCall('run-1', 'call-run-1')
      ).toBeNull();
      query.mockRestore();

      const engine = postgresEngine(pool);
      const documents = new SqlDocumentStore(engine, testDocumentContent(pool));
      const actor = { tenantId: 'tenant', userId: 'owner' };
      async function commit(documentId: string, version: number) {
        const content = Buffer.from(`body ${documentId} ${version}`);
        await documents.commitBatch(actor, documentId, {
          expectedVersion: version - 1,
          revision: {
            id: documentId,
            version,
            content,
            digest: documentDigest(content),
            format: 'docx',
            sourceName: documentId
          },
          proposals: [],
          receipt: { key: `write-${documentId}-${version}`, digest: 'a'.repeat(64), response: {} }
        });
      }
      await commit('doc', 1);
      await commit('doc', 2);
      const documentIds = ['doc', ...Array.from({ length: 256 }, () => newEntityId())];
      for (const id of documentIds.slice(1)) await commit(id, 1);
      const refs = Array.from({ length: 257 }, (_, i) => ({
        documentId: 'doc',
        version: (i % 2) + 1
      }));
      const documentQueries = vi.spyOn(engine, 'query');
      const batchSizes = (paramsPerReference: number) =>
        documentQueries.mock.calls
          .filter(
            ([statement]) =>
              statement.includes('FROM document_revisions') &&
              (statement.includes('document_id=? AND version=?') ||
                statement.includes('document_id IN'))
          )
          .map(([statement, values = []]) => {
            expect(statement).not.toMatch(/(^|[\s,])(r\.)?content(\s*,|\s+FROM)/);
            expect(values.slice(0, 2)).toEqual([actor.tenantId, actor.userId]);
            return (values.length - 2) / paramsPerReference;
          });
      const revisions = await documents.readRevisionMetadataMany(actor, refs);
      expect(batchSizes(2)).toEqual([2]);
      expect(revisions.map(({ version }) => version)).toEqual(refs.map(({ version }) => version));
      expect(revisions[0]).toEqual(await documents.readRevisionMetadata(actor, 'doc', 1));
      expect(revisions[1]).toEqual(await documents.readRevisionMetadata(actor, 'doc', 2));
      for (const denied of [
        { tenantId: 'other', userId: 'owner' },
        { tenantId: 'tenant', userId: 'other' }
      ])
        await expect(documents.readRevisionMetadataMany(denied, refs)).rejects.toMatchObject({
          code: 'document_not_found'
        });
      await expect(
        documents.readRevisionMetadataMany(actor, [...refs, { documentId: 'missing', version: 1 }])
      ).rejects.toMatchObject({ code: 'document_not_found' });
      // Current heads batch over distinct documents, so 257 of them split in two.
      await pool.query(
        `INSERT INTO document_revisions (tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name)
         SELECT $1,$2,'head-' || n,1,'x',$3,'text','head.txt' FROM generate_series(1,257) AS n`,
        [actor.tenantId, actor.userId, documentDigest(Buffer.from('x'))]
      );
      const headIds = Array.from({ length: 257 }, (_, index) => `head-${index + 1}`);
      documentQueries.mockClear();
      const heads = await documents.readCurrentMetadataMany(actor, headIds);
      expect(batchSizes(1)).toEqual([256, 1]);
      expect(heads).toHaveLength(257);
      expect(heads.every((head) => head.version === 1)).toBe(true);
      const distinct = documentIds.map((documentId) => ({ documentId, version: 1 }));
      documentQueries.mockClear();
      const history = await documents.readRevisionMetadataMany(actor, distinct);
      expect(batchSizes(2)).toEqual([256, 1]);
      expect(history.map(({ documentId, version }) => ({ documentId, version }))).toEqual(distinct);
      documentQueries.mockClear();
      const current = await documents.readCurrentMetadataMany(actor, documentIds);
      expect(batchSizes(1)).toEqual([256, 1]);
      expect(current).toEqual([revisions[1], ...history.slice(1)]);
      for (const denied of [
        { tenantId: 'other', userId: 'owner' },
        { tenantId: 'tenant', userId: 'other' }
      ])
        await expect(documents.readCurrentMetadataMany(denied, ['doc'])).rejects.toMatchObject({
          code: 'document_not_found'
        });
      await expect(
        documents.readCurrentMetadataMany(actor, ['doc', 'missing'])
      ).rejects.toMatchObject({ code: 'document_not_found' });
      documentQueries.mockRestore();
    } finally {
      vi.restoreAllMocks();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60_000
);

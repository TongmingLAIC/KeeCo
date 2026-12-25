import { testDocumentContent } from './helpers/document-content.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  PgRunStore,
  buildExecutionBinding,
  sessionToolEvidence,
  type AgentReferenceRequest
} from '@keeco/agent-runtime';
import { SqlDocumentStore, documentDigest } from '@keeco/document';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { pgSessionStore } from '@keeco/session';
import {
  createPgOfficeWorkingResourceContributor,
  pgOfficeWorkingResourceSource,
  SessionModelMessages,
  SqlSessionMessageEvidenceSource,
  SessionEvidenceReader,
  officeEvidenceAuthorizer
} from '@keeco/execution-plane';
import { dropTestSchema, migrateTestSchema, queryText } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'reconstructs bounded current Office resources from both real ledgers, with fresh domain and Session authority',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Missing database');
    const schema = `office_working_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const sessions = pgSessionStore(pool),
        runs = new PgRunStore(pool),
        documents = new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool));
      const actor = { tenantId: 'tenant', userId: 'owner' };
      const principal = {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        subject: { kind: 'user' as const, id: 'owner' },
        source: 'http-session' as const,
        delegatedBy: null
      };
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
      const digests: string[] = [];
      const commit = async (documentId: string, version: number) => {
        const content = Buffer.from(`BODY ${documentId} ${version}`.repeat(5000)),
          digest = documentDigest(content);
        await documents.commitBatch(actor, documentId, {
          expectedVersion: version - 1,
          revision: {
            id: documentId,
            version,
            content,
            digest,
            format: 'docx',
            sourceName: 'file.docx'
          },
          proposals: [],
          receipt: { key: `commit-${version}`, digest: 'a'.repeat(64), response: {} }
        });
        return digest;
      };
      for (let i = 0; i < 10; i++) digests.push(await commit(`document-${i}`, 1));
      const headDigest = await commit('document-9', 2);
      const source = pgOfficeWorkingResourceSource(pool);
      for (const kind of ['legacy', 'harness']) {
        await sessions.createSession({
          sessionId: kind,
          tenantId: 'tenant',
          workspaceId: 'workspace',
          ownerType: 'human',
          ownerId: 'owner',
          title: 'resources',
          now: new Date()
        });
        await pool.query(
          `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind,session_id,session_stop_epoch,run_role)
          VALUES($1,'tenant','workspace','test',$1,$1,'running',$2,$3,'{}','{}',1,'null','null',now(),now(),$1,$1,0,'root')`,
          [
            kind,
            {
              principal,
              prompt: 'continue',
              sessionContext: {
                sessionId: kind,
                sourceInputSeq: 0,
                policyRevision: 0,
                digest: 'snapshot',
                sections: []
              }
            },
            binding
          ]
        );
        const insert = async (
          suffix: string,
          value: Record<string, unknown>,
          options: {
            operation?: string;
            outcome?: string;
            documentId?: string;
            otherLedger?: boolean;
            isError?: boolean;
            envelope?: boolean;
          } = {}
        ) => {
          const operation = options.operation ?? 'compose';
          const tool = options.envelope ? 'office.use' : `office.${operation}`;
          const args = {
            ...(options.envelope ? { operation } : {}),
            arguments: {
              documentId: options.documentId ?? value['documentId'],
              plan: { text: 'OMIT'.repeat(10000) }
            }
          };
          const legacy = (kind === 'legacy') !== !!options.otherLedger;
          const id = `${kind}-${suffix}`;
          if (legacy)
            await pool.query(
              `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at)
            VALUES($1,$2,'task','tool',$3,$6,'1.0.0',$4,$1,1,'idempotent',$5,now(),now())`,
              [
                id,
                kind,
                options.outcome ?? 'succeeded',
                { ...args, toolCallId: id, rawArguments: JSON.stringify(args) },
                value,
                tool
              ]
            );
          else
            await pool.query(
              `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,dispatch_state,kind,intent_recorded_at,receipt_recorded_at,intent,receipt)
            VALUES($1,$2,$2,$5,'completed','tool',now(),now(),$3,$4)`,
              [
                kind,
                id,
                { arguments: args },
                {
                  outcome: options.outcome ?? 'succeeded',
                  result: { value, isError: options.isError ?? false }
                },
                tool
              ]
            );
        };
        for (let i = 0; i < 10; i++)
          await insert(
            `receipt-${i}`,
            {
              documentId: `document-${i}`,
              version: 1,
              digest: digests[i],
              metadata: { text: 'OMIT'.repeat(10000) }
            },
            { operation: i === 9 ? 'create' : 'compose', envelope: i % 2 === 0 }
          );
        const valid = { documentId: 'document-9', version: 1, digest: digests[9] };
        await insert('wrong-ledger', { ...valid, documentId: 'foreign' }, { otherLedger: true });
        await insert('failed', valid, { outcome: 'failed' });
        await insert('proposal', { ...valid, proposalId: 'proposal' });
        await insert('candidate', { ...valid, candidate: true });
        await insert('scope', { ...valid, reviewScopes: [] });
        await insert('status', { ...valid, status: 'proposed' });
        await insert('mismatch', valid, { documentId: 'different' });
        await insert('fraction', { ...valid, version: 1.5 });
        await insert('unsafe', { ...valid, version: 9007199254740992 });
        await insert('string-version', { ...valid, version: '1' });
        await insert('object-version', { ...valid, version: {} });
        await insert('bad-digest', { ...valid, digest: 'wrong' });
        if (kind === 'harness') await insert('error-envelope', valid, { isError: true });
        const identity = (await runs.getWorkingIdentity(kind))!;
        const query = vi.spyOn(pg.Client.prototype, 'query');
        const facts = (await source.read(identity))!;
        expect(facts.totalResources).toBe(10);
        expect(facts.resources).toHaveLength(8);
        expect(facts.resources[0]).toMatchObject({
          callId: `${kind}-receipt-9`,
          documentId: 'document-9',
          version: 1
        });
        expect(JSON.stringify(facts)).not.toMatch(/OMIT|BODY/);
        // Only the bounded projection, never raw input/result columns, leaves PostgreSQL.
        const calls = query.mock.calls as unknown as [string | pg.QueryConfig, unknown?][];
        const projection = calls.findIndex(([sql]) => queryText(sql).includes('AS document_id'));
        expect(calls[projection]![1]).toEqual([kind, 8]);
        const { fields, rows } = await (query.mock.results[projection]!
          .value as Promise<pg.QueryResult>);
        expect(rows).toHaveLength(8);
        expect(fields.map(({ name }) => name).sort()).toEqual([
          'call_id',
          'digest',
          'document_id',
          'operation',
          'recorded_at',
          'total',
          'version'
        ]);
        query.mockRestore();
        const request: AgentReferenceRequest = {
          runId: kind,
          principal,
          sessionId: kind,
          scope: { tenantId: 'tenant', workspaceId: 'workspace' }
        };
        const contributor = createPgOfficeWorkingResourceContributor(pool, runs, documents);
        const content = (await contributor.contribute(request))!;
        expect(JSON.parse(content)).toMatchObject({
          totalResources: 10,
          omittedResources: 2,
          resources: [
            {
              documentId: 'document-9',
              observed: { version: 1 },
              current: { version: 2, digest: headDigest },
              state: 'changed-since-observation'
            },
            ...Array.from({ length: 7 }, () => ({}))
          ]
        });
        await createPgOfficeWorkingResourceContributor(
          pool,
          new PgRunStore(pool),
          new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool))
        ).validate!(request, content);
        await pool.query(
          `UPDATE agent_runs SET binding=jsonb_set(binding,'{tools}','[]') WHERE id=$1`,
          [kind]
        );
        await expect(contributor.validate!(request, content)).rejects.toThrow(
          'changed_before_adoption'
        );
        await pool.query(`UPDATE agent_runs SET binding=$2 WHERE id=$1`, [kind, binding]);
        await pool.query(
          `UPDATE session_memberships SET status='removed' WHERE session_id=$1 AND principal_id='owner'`,
          [kind]
        );
        await expect(contributor.validate!(request, content)).rejects.toThrow();
        await pool.query(
          `UPDATE session_memberships SET status='active' WHERE session_id=$1 AND principal_id='owner'`,
          [kind]
        );
        const scoped = {
          selection: {
            documentId: 'document-9',
            version: 1,
            digest: digests[9],
            format: 'docx',
            name: 'file.docx',
            label: 'paragraph',
            blockId: 'p1'
          },
          annotations: []
        };
        await pool.query(
          `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content,claim)
          VALUES($1,$1,'tenant',1,'human','owner',$2,'advance','{}',$3)`,
          [kind, { documentReferences: [scoped] }, { claimedByRun: kind }]
        );
        expect(await contributor.contribute(request)).toBeNull();
        await expect(contributor.validate!(request, content)).rejects.toThrow(
          'changed_before_adoption'
        );
        await pool.query('DELETE FROM session_inputs WHERE id=$1', [kind]);
        await pool.query('UPDATE sessions SET stop_epoch=1 WHERE id=$1', [kind]);
        await expect(contributor.validate!(request, content)).rejects.toThrow('access_denied');
        await pool.query('UPDATE sessions SET stop_epoch=0 WHERE id=$1', [kind]);
        // An unrelated document change should not invalidate this bounded set.
        await commit('document-0', kind === 'legacy' ? 2 : 3);
        await contributor.validate!(request, content);
        await pool.query(
          `UPDATE document_revisions SET content_digest=$1, content_ref=jsonb_set(content_ref,'{digest}',to_jsonb($1::text)) WHERE tenant_id='tenant' AND owner_user_id='owner' AND document_id='document-9' AND version=2`,
          ['b'.repeat(64)]
        );
        await expect(contributor.validate!(request, content)).rejects.toThrow(
          'changed_before_adoption'
        );
        await pool.query(
          `UPDATE document_revisions SET content_digest=$1, content_ref=jsonb_set(content_ref,'{digest}',to_jsonb($1::text)) WHERE tenant_id='tenant' AND owner_user_id='owner' AND document_id='document-9' AND version=2`,
          [headDigest]
        );
        // A new Run has no local Office receipts: restore only the sealed,
        // still-visible source from the prior legacy/native ledger.
        const resumeId = `resume-${kind}`;
        const callId = `${kind}-receipt-9`;
        const messages = new SessionModelMessages(
          new SqlSessionMessageEvidenceSource(postgresEngine(pool)),
          new PgRunLedgerPort(pool, { leaseMs: 30000 }),
          sessions
        );
        const trace = await messages
          .createContextReader('tenant', kind, [{ runId: kind, callId }])
          .getCall(kind, callId);
        expect(trace).not.toBeNull();
        const section = {
          role: 'notice' as const,
          inputId: null,
          text: JSON.stringify({
            traceReference: `call:${kind}:${callId}`,
            trace,
            truncated: false
          })
        };
        const evidence = sessionToolEvidence([section])[0]!;
        await sessions.foldItemEvent({ tenantId: 'tenant' }, kind, {
          itemId: evidence.reference,
          kind: 'call',
          parentItemId: null,
          audience: 'members',
          throughSeq: 1,
          payload: { kind: 'tool', runId: kind, callId, tool: evidence.tool, sourceInputSeq: 1 },
          now: new Date()
        });
        await pool.query("UPDATE agent_runs SET status='succeeded' WHERE id=$1", [kind]);
        await pool.query(
          `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind,session_id,session_stop_epoch,run_role)
          SELECT $1,tenant_id,workspace_id,authority,$1,$1,'running',jsonb_set(input,'{sessionContext,sections}',$3::jsonb),binding,budget,usage,lease_generation,barrier,driver_state,now(),now(),execution_kind,session_id,session_stop_epoch,'root' FROM agent_runs WHERE id=$2`,
          [resumeId, kind, JSON.stringify([section])]
        );
        const history = new SessionEvidenceReader({
          store: sessions,
          messages,
          authorizeSources: officeEvidenceAuthorizer(pool, documents)
        });
        const resumed = createPgOfficeWorkingResourceContributor(pool, runs, documents, history);
        const resumeRequest = { ...request, runId: resumeId };
        const restored = (await resumed.contribute(resumeRequest))!;
        expect(JSON.parse(restored)).toMatchObject({
          coverage: 'current-run-and-sealed-session-office-receipts',
          totalResources: 1,
          resources: [
            {
              observed: {
                runId: kind,
                operation: 'create',
                version: 1,
                receiptRecordedAt: null,
                evidence: { reference: evidence.reference }
              },
              current: { version: 2, digest: headDigest }
            }
          ]
        });
        await resumed.validate!(resumeRequest, restored);
        await pool.query(
          `UPDATE session_memberships SET history_grant=false,history_from_input_seq=2 WHERE session_id=$1 AND principal_id='owner'`,
          [kind]
        );
        await expect(resumed.validate!(resumeRequest, restored)).rejects.toThrow('access_denied');
        await pool.query(
          `UPDATE session_memberships SET history_grant=true,history_from_input_seq=0 WHERE session_id=$1 AND principal_id='owner'`,
          [kind]
        );
        if (kind === 'legacy')
          await pool.query(
            `UPDATE agent_calls SET result=jsonb_set(result,'{metadata,text}','"changed"') WHERE id=$1`,
            [callId]
          );
        else
          await pool.query(
            `UPDATE agent_call_correlations SET receipt=jsonb_set(receipt,'{result,value,metadata,text}','"changed"') WHERE run_id=$1 AND call_id=$2`,
            [kind, callId]
          );
        await expect(resumed.validate!(resumeRequest, restored)).rejects.toThrow(
          'changed_or_unavailable'
        );
      }
    } finally {
      vi.restoreAllMocks();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60_000
);

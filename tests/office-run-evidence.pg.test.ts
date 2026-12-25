import { testDocumentContent } from './helpers/document-content.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { AgentContextService, agentContextConfigSchema } from '@keeco/agent-context';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  PgRunStore,
  buildExecutionBinding,
  referenceRequestFacts,
  sessionToolEvidence,
  sessionContextTranscript,
  type DriverTranscriptEntry
} from '@keeco/agent-runtime';
import { SqlDocumentStore, documentDigest } from '@keeco/document';
import { pgSessionStore } from '@keeco/session';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import {
  NativeAgentTools,
  officeRunEvidenceAuthorizer,
  officeCurrentRunStrategy,
  officeCombinedStrategy,
  officeEvidenceAuthorizer,
  SessionEvidenceReader,
  SessionModelMessages,
  SqlSessionMessageEvidenceSource,
  type NativeSessionCapabilities
} from '@keeco/execution-plane';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'revalidates Office source authority on legacy and native ledger readback after reconstruction',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Missing database');
    const schema = `office_readback_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    let target: NativeAgentTools | undefined;
    try {
      await migrateTestSchema(pool, schema);
      const sessions = pgSessionStore(pool);
      for (const kind of ['legacy', 'harness'])
        await sessions.createSession({
          sessionId: kind,
          tenantId: 'tenant',
          workspaceId: 'workspace',
          ownerType: 'human',
          ownerId: 'owner',
          title: 'readback',
          now: new Date()
        });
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
        tools: ['office.use', 'agent.result'].map((capability) => ({
          capability,
          capabilityVersion: '1.0.0',
          plugin: null,
          operations: []
        })),
        skills: [],
        budget: { maxCalls: 20, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
        compilerVersion: 'test/v1',
        targetRequirements: {
          networkPolicy: null,
          deploymentTarget: null,
          sandboxProvider: null
        }
      });
      const documents = new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool));
      const digests: string[] = [];
      for (const version of [1, 2]) {
        const content = Buffer.from(`Document version ${version} 😀`);
        const digest = documentDigest(content);
        digests.push(digest);
        await documents.commitBatch({ tenantId: 'tenant', userId: 'owner' }, 'document', {
          expectedVersion: version - 1,
          revision: {
            id: 'document',
            version,
            content,
            digest,
            format: 'docx',
            sourceName: 'test.docx'
          },
          proposals: [],
          receipt: { key: `commit-${version}`, digest: 'a'.repeat(64), response: {} }
        });
      }
      // Reading a successful past version must not require it to be the head.
      const result = {
        documentId: 'document',
        version: 1,
        digest: digests[0],
        metadata: { text: 'Document version 1 😀'.repeat(1500) }
      };
      const arguments_ = {
        operation: 'compose',
        arguments: {
          documentId: 'document',
          plan: { kind: 'docx', blocks: [{ type: 'paragraph', text: 'Body 😀'.repeat(1500) }] }
        }
      };
      for (const kind of ['legacy', 'harness']) {
        await pool.query(
          `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind,session_id,session_stop_epoch,run_role)
          VALUES($1,'tenant','workspace','test',$1,$1,'running',$2,$3,'{}','{}',1,'null','null',now(),now(),$1,$1,0,'root')`,
          [
            kind,
            {
              principal,
              prompt: 'read',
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
        if (kind === 'legacy')
          await pool.query(
            `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at)
          VALUES('canonical','legacy','task','tool','succeeded','office.use','1.0.0',$1,'canonical',1,'idempotent',$2,now(),now())`,
            [{ toolCallId: 'alias', rawArguments: JSON.stringify(arguments_, null, 2) }, result]
          );
        else
          await pool.query(
            `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,dispatch_state,kind,intent_recorded_at,receipt_recorded_at,intent,receipt)
          VALUES('harness','tool:alias','attempt','office.use','completed','tool',now(),now(),$1,$2)`,
            [{ arguments: arguments_ }, { outcome: 'succeeded', result: { value: result } }]
          );
      }
      const store = new PgRunStore(pool);
      target = new NativeAgentTools({ store });
      target.bindSessionCapabilities(
        () =>
          ({
            resourceRunEvidence: {
              office: officeRunEvidenceAuthorizer(
                pool,
                new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool)),
                new PgRunStore(pool)
              ).authorize
            }
          }) as unknown as NativeSessionCapabilities
      );
      for (const kind of ['legacy', 'harness']) {
        const run = (await store.getRun(kind))!;
        for (const part of ['result', 'arguments'] as const) {
          const first = await target.invokeTool(
            'agent.result',
            { callId: 'alias', part, maxCharacters: 7 },
            run
          );
          let page = first;
          let content = String(first['content']);
          while (page['nextOffset'] !== null) {
            expect(page['nextOffset']).toBe(content.length);
            page = await target.invokeTool(
              'agent.result',
              {
                callId: first['callId'],
                part,
                offset: content.length,
                expectedDigest: first['contentDigest']
              },
              run
            );
            expect(String(page['content']).length).toBeGreaterThan(0);
            expect(String(page['content']).length).toBeLessThanOrEqual(4096);
            content += String(page['content']);
          }
          expect(content).toBe((await store.readToolEvidence(kind, 'alias'))![part]!.content);
          if (part === 'arguments')
            expect(first['encoding']).toBe(kind === 'legacy' ? 'recorded-json' : 'stored-json');
        }
      }
      for (let index = 1; index < 4; index++) {
        await pool.query(
          `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at)
          SELECT $1,run_id,task_id,kind,status,capability_id,capability_version,input || jsonb_build_object('toolCallId',$2::text),$1,generation,side_effect,result,created_at,updated_at FROM agent_calls WHERE id='canonical'`,
          [`canonical-${index}`, `alias-${index}`]
        );
        await pool.query(
          `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,dispatch_state,kind,intent_recorded_at,receipt_recorded_at,intent,receipt)
          SELECT run_id,$1,$1,provider_or_tool,dispatch_state,kind,intent_recorded_at,receipt_recorded_at,intent,receipt FROM agent_call_correlations WHERE call_id='tool:alias'`,
          [`tool:alias-${index}`]
        );
      }
      for (const kind of ['legacy', 'harness']) {
        const run = (await store.getRun(kind))!;
        const composer = new AgentContextService(
          new Context(),
          agentContextConfigSchema.parse({ strategy: 'office-current-run-v1' })
        );
        composer.addStrategy(
          officeCurrentRunStrategy(store, officeRunEvidenceAuthorizer(pool, documents, store))
        );
        try {
          const transcript: DriverTranscriptEntry[] = [
            { role: 'user', content: 'keep the constraint' }
          ];
          for (let index = 0; index < 4; index++) {
            const id = index ? `alias-${index}` : 'alias';
            const evidence = (await store.readToolEvidence(kind, id))!;
            transcript.push(
              {
                role: 'assistant',
                content: '',
                toolCalls: [{ id, name: evidence.tool, arguments: evidence.arguments!.content }]
              },
              { role: 'tool', toolCallId: id, content: evidence.result.content }
            );
          }
          const spec = target.toolSpecs().find((spec) => spec.id === 'agent.result')!;
          const request = {
            runId: run.id,
            iteration: 4,
            principal,
            scope: { tenantId: run.tenantId, workspaceId: run.workspaceId },
            sessionId: kind,
            transcript,
            tools: [{ id: spec.id, inputSchema: spec.schema }]
          };
          const assembled = await composer.assemble(request);
          expect(assembled.compactedEntryCount).toBe(2);
          expect(assembled.transcript.slice(-4)).toEqual(transcript.slice(-4));
          await composer.validateHistory(
            referenceRequestFacts(request),
            assembled.historyAdoption!
          );
          await pool.query(
            `UPDATE document_revisions SET content_digest=$1, content_ref=jsonb_set(content_ref,'{digest}',to_jsonb($1::text)) WHERE version=1`,
            ['b'.repeat(64)]
          );
          await expect(
            composer.validateHistory(referenceRequestFacts(request), assembled.historyAdoption!)
          ).rejects.toThrow('source_denied');
          await pool.query(
            `UPDATE document_revisions SET content_digest=$1, content_ref=jsonb_set(content_ref,'{digest}',to_jsonb($1::text)) WHERE version=1`,
            [digests[0]]
          );
        } finally {
          composer.release();
        }
      }
      for (const kind of ['legacy', 'harness']) {
        const previousRun = `previous-${kind}`,
          previousCall = `previous-call-${kind}`;
        await pool.query(
          `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind,session_id,session_stop_epoch,run_role)
          SELECT $1,tenant_id,workspace_id,authority,$1,$1,'succeeded',input,binding,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,'legacy',session_id,session_stop_epoch,'root' FROM agent_runs WHERE id=$2`,
          [previousRun, kind]
        );
        await pool.query(
          `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at)
          SELECT $1,$2,task_id,kind,status,capability_id,capability_version,input,$1,generation,side_effect,result,created_at,updated_at FROM agent_calls WHERE id='canonical'`,
          [previousCall, previousRun]
        );
        const messages = new SessionModelMessages(
          new SqlSessionMessageEvidenceSource(postgresEngine(pool)),
          new PgRunLedgerPort(pool, { leaseMs: 30000 }),
          sessions
        );
        const trace = await messages
          .createContextReader('tenant', kind, [{ runId: previousRun, callId: previousCall }])
          .getCall(previousRun, previousCall);
        expect(trace).not.toBeNull();
        const section = {
          role: 'notice' as const,
          inputId: null,
          text: JSON.stringify({
            traceReference: `call:${previousRun}:${previousCall}`,
            trace,
            truncated: false
          })
        };
        const evidence = sessionToolEvidence([section])[0]!;
        expect(evidence).toBeDefined();
        await sessions.foldItemEvent({ tenantId: 'tenant' }, kind, {
          itemId: evidence.reference,
          kind: 'call',
          parentItemId: null,
          audience: 'members',
          throughSeq: 1,
          payload: {
            kind: 'tool',
            runId: previousRun,
            callId: previousCall,
            tool: 'office.use',
            sourceInputSeq: 1
          },
          now: new Date()
        });
        await pool.query(
          `UPDATE agent_runs SET input=jsonb_set(input,'{sessionContext,sections}',$1::jsonb) WHERE id=$2`,
          [JSON.stringify([section]), kind]
        );
        const reader = new SessionEvidenceReader({
          store: sessions,
          messages,
          authorizeSources: officeEvidenceAuthorizer(pool, documents)
        });
        const composer = new AgentContextService(
          new Context(),
          agentContextConfigSchema.parse({ strategy: 'office-combined-v1' })
        );
        composer.addStrategy(
          officeCombinedStrategy(store, reader, officeRunEvidenceAuthorizer(pool, documents, store))
        );
        try {
          const transcript = sessionContextTranscript([section]);
          transcript.push({ role: 'user', content: 'Continue with the same constraints' });
          for (let index = 0; index < 4; index++) {
            const id = index ? `alias-${index}` : 'alias';
            const live = (await store.readToolEvidence(kind, id))!;
            transcript.push(
              {
                role: 'assistant',
                content: '',
                toolCalls: [{ id, name: live.tool, arguments: live.arguments!.content }]
              },
              { role: 'tool', toolCallId: id, content: live.result.content }
            );
          }
          const request = {
            runId: kind,
            iteration: 4,
            principal,
            scope: { tenantId: 'tenant', workspaceId: 'workspace' },
            sessionId: kind,
            transcript,
            historicalEvidence: [evidence],
            tools: target
              .toolSpecs()
              .filter((spec) => ['agent.result', 'session.evidence.read'].includes(spec.id))
              .map((spec) => ({ id: spec.id, inputSchema: spec.schema }))
          };
          const output = await composer.assemble(request);
          expect(output.compactedEntryCount).toBe(3);
          await composer.validateHistory(
            referenceRequestFacts(request),
            JSON.parse(JSON.stringify(output.historyAdoption))
          );
          await pool.query(
            `UPDATE agent_calls SET input=input || '{"rawArguments":"{}"}'::jsonb WHERE id=$1`,
            [previousCall]
          );
          await expect(
            composer.validateHistory(referenceRequestFacts(request), output.historyAdoption!)
          ).rejects.toThrow('changed_or_unavailable');
        } finally {
          composer.release();
        }
      }
      await pool.query(
        `UPDATE document_revisions SET content_digest=$1, content_ref=jsonb_set(content_ref,'{digest}',to_jsonb($1::text)) WHERE version=1`,
        ['b'.repeat(64)]
      );
      for (const kind of ['legacy', 'harness'])
        await expect(
          target.invokeTool('agent.result', { callId: 'alias' }, (await store.getRun(kind))!)
        ).rejects.toThrow('source_denied');
      await pool.query(
        `UPDATE document_revisions SET content_digest=$1, content_ref=jsonb_set(content_ref,'{digest}',to_jsonb($1::text)) WHERE version=1`,
        [digests[0]]
      );
      await pool.query(`UPDATE sessions SET stop_epoch=1 WHERE id IN ('legacy','harness')`);
      for (const kind of ['legacy', 'harness'])
        await expect(
          target.invokeTool(
            'agent.result',
            { callId: 'alias', part: 'arguments' },
            (await store.getRun(kind))!
          )
        ).rejects.toThrow('session_authorization_revoked');
    } finally {
      await target?.close();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60000
);

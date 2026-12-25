import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { consoleFixture } from './helpers/console-plugins.js';
import { createModelProviderFetch } from '@keeco/model-gateway';
import { managementCookie } from './helpers/account-world.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { approvedOfficeAgent, installOffice } from './helpers/office-agent-fixture.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Context, type Fiber } from '@keeco/cordis';

import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { approvalDigest, PgRunStore, type ExecutionPrincipal } from '@keeco/agent-runtime';
import { PgSessionAdmission, SessionService, pgSessionStore } from '@keeco/session';
import {
  AccountIdentityService,
  AccountParticipationService,
  LoginThrottle
} from '@keeco/identity';
import { composeExecutionWorker, createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import { OFFICE_USE_CAPABILITY } from '@keeco/plugins/documents';
import { createOfficePlugin } from '@keeco/plugins/documents';
import type { OfficeHost } from '@keeco/plugins/composition/libraries/documents/runtime';
import { buildApp } from '../apps/api/src/app.js';
import { permissionControl } from './helpers/permission-policy.js';

const describePg = existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml')
  ? describe
  : describe.skip;
const officePath = '/api/v1/plugins/deployment:keeco.office.office/tools';

describePg('personal and shared Document execution through production assemblies', () => {
  it('creates Office documents in API and worker, preserves editing, meters the selected scope and rechecks departure', async () => {
    const loaded = await loadConfig(
      process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
    );
    if (!loaded.database) throw new Error('Integration database required');
    const schema = `person_document_${randomBytes(8).toString('hex')}`;
    const database = boundedTestDatabase(loaded.database, schema);
    const pool = createPool(database, () => {}, configSchema.parse({}).runtime.authority);
    const directory = await mkdtemp(join(tmpdir(), 'keeco-person-document-'));
    const requests: Record<string, unknown>[] = [];
    const createOperation = {
      operation: 'create',
      arguments: { format: 'pptx', title: 'Generated research', theme: 'business' }
    };
    let officeOperation: { operation: string; arguments: Record<string, unknown> } =
      createOperation;
    const provider = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      const parsed = JSON.parse(body) as {
        messages: { role: string; tool_call_id?: string }[];
        tools?: { function: { name: string } }[];
      };
      requests.push(parsed);
      if (!parsed.tools?.length) {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            id: 'title-protocol-fixture',
            object: 'chat.completion',
            model: 'fixture',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Research document' },
                finish_reason: 'stop'
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
          })
        );
        return;
      }
      const currentTurn = parsed.messages.slice(
        1 + parsed.messages.findLastIndex((message) => message.role === 'user')
      );
      const hasResult = currentTurn.some(
        (message) => message.role === 'tool' && message.tool_call_id === 'office-tool-call'
      );
      const tool =
        parsed.tools?.find((entry) =>
          [OFFICE_USE_CAPABILITY, 'office_use'].includes(entry.function.name)
        )?.function.name ??
        parsed.tools?.find(
          (entry) =>
            /office/i.test(entry.function.name) && !/capabilities/i.test(entry.function.name)
        )?.function.name;
      const finishTool = parsed.tools?.find((entry) =>
        ['agent.finish', 'agent_finish'].includes(entry.function.name)
      )?.function.name;
      const discovery = parsed.tools?.find((entry) =>
        ['tools_load', 'tools.load'].includes(entry.function.name)
      )?.function.name;
      const shouldDiscover = !tool && discovery !== undefined;
      const shouldFinish = hasResult && finishTool !== undefined;
      const message =
        hasResult && !shouldFinish
          ? { role: 'assistant', content: 'Document created from the observed tool result.' }
          : {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: shouldDiscover
                    ? 'discover-tool-call'
                    : shouldFinish
                      ? 'finish-tool-call'
                      : 'office-tool-call',
                  type: 'function',
                  function: {
                    name: shouldDiscover ? discovery : shouldFinish ? finishTool : tool,
                    arguments: JSON.stringify(
                      shouldDiscover
                        ? { names: ['office.use', 'agent.finish'] }
                        : shouldFinish
                          ? {
                              status: 'completed',
                              summary: 'Document created from the observed tool result.'
                            }
                          : officeOperation
                    )
                  }
                }
              ]
            };
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          id: 'protocol-fixture',
          object: 'chat.completion',
          model: 'fixture',
          choices: [
            { index: 0, message, finish_reason: hasResult && !shouldFinish ? 'stop' : 'tool_calls' }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 }
        })
      );
    });
    await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider socket missing');
    const providerPort = address.port;
    const config = configSchema.parse({
      consolePlugins: (await consoleFixture(directory)).config,
      database,
      logging: { level: 'silent' },
      artifacts: { directory },
      identity: { cookieName: `keeco_${schema}` },
      secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
    });
    let built: Awaited<ReturnType<typeof buildApp>> | undefined;
    let worker: Awaited<ReturnType<typeof composeExecutionWorker>> | undefined;
    const officeRoot = new Context();
    const officeFibers = new Set<Fiber>();
    let firstOfficeHost: OfficeHost | undefined;
    try {
      await migrateTestSchema(pool, schema);
      built = await buildApp(config, {
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true })
      });
      const app = built.app;
      const system = await app.inject({ url: '/api/v1/system' });
      expect(system.statusCode).toBe(200);
      expect(system.json().components).toContainEqual(
        expect.objectContaining({ id: 'office-cordis', state: 'active' })
      );
      async function register(name: string) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email: `${name}@example.test`, password: 'personal-password-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        const raw = response.headers['set-cookie'];
        const cookie = (Array.isArray(raw) ? raw[0]! : raw!).split(';')[0]!;
        const me = (await app.inject({ url: '/api/v1/me', headers: { cookie } })).json();
        return { cookie, id: me.id as string, tenantId: me.tenantId as string };
      }
      const person = await register('person');
      const colleague = await register('colleague');
      async function model(resourceTenantId: string, shared: boolean, memberId?: string) {
        const headers = shared
          ? {
              cookie: await managementCookie(
                app,
                person.cookie,
                'personal-password-123',
                resourceTenantId
              ),
              'x-keeco-credential-audience': 'management'
            }
          : { cookie: person.cookie };
        const scope = shared ? 'platform' : 'own';
        const connection = await app.inject({
          method: 'POST',
          url: `/api/v1/model-providers?scope=${scope}${shared ? `&resourceTenantId=${resourceTenantId}` : ''}`,
          headers,
          payload: {
            providerKey: 'office-model',
            name: 'Office model',
            baseUrl: `http://127.0.0.1:${providerPort}/v1`,
            apiKey: 'protocol-fixture-key'
          }
        });
        expect(connection.statusCode, connection.body).toBe(201);
        const created = await app.inject({
          method: 'POST',
          url: `/api/v1/models?scope=${scope}${shared ? `&resourceTenantId=${resourceTenantId}` : ''}`,
          headers,
          payload: {
            providerId: connection.json().data.id,
            modelId: shared ? 'shared-office-model' : 'office-model',
            upstreamModelId: 'fixture',
            name: 'Office model'
          }
        });
        expect(created.statusCode, created.body).toBe(201);
        if (shared) {
          const granted = await app.inject({
            method: 'POST',
            url: `/api/v1/model-grants?resourceTenantId=${resourceTenantId}`,
            headers,
            payload: { modelCatalogId: created.json().data.id, scope: 'user', subjectId: memberId }
          });
          expect(granted.statusCode, granted.body).toBe(201);
          return;
        }
        expect(
          (
            await app.inject({
              method: 'POST',
              url: '/api/v1/models/preference/update',
              headers,
              payload: {
                modelScope: shared ? 'tenant' : 'personal',
                defaultModelId: 'office-model'
              }
            })
          ).statusCode
        ).toBe(200);
      }
      await model(person.id, false);
      const capabilityResponse = await app.inject({
        url: '/api/v1/account/permission-activity',
        headers: { cookie: person.cookie }
      });
      for (const id of [
        'office.use',
        'office.create',
        'office.inspect',
        'office.transact',
        'office.export'
      ]) {
        const capability = capabilityResponse
          .json()
          .capabilities.find((row: { id: string }) => row.id === id);
        expect(capability?.registered, id).toBe(true);
      }
      const submitSession = async (text: string, sessionId?: string) => {
        const draft = await app.inject({
          method: 'POST',
          url: '/api/v1/session-drafts',
          headers: { cookie: person.cookie },
          payload: {}
        });
        expect(draft.statusCode, draft.body).toBeLessThan(300);
        const submitted = await app.inject({
          method: 'POST',
          url: '/api/v1/session-inputs',
          headers: { cookie: person.cookie },
          payload: {
            submissionToken: draft.json().submissionToken,
            kind: 'advance',
            text,
            modelId: 'office-model',
            executionOptions: { approvalMode: sessionId ? 'on_demand' : 'full_access' },
            ...(sessionId ? { sessionId } : {})
          }
        });
        expect(submitted.statusCode, submitted.body).toBeLessThan(300);
        return submitted.json().sessionId as string;
      };
      const nativeSessionId = await submitSession('Create a document in this session');
      // The account capability grant authorizes this session tool. Later edits
      // still require the current document version and digest.
      const nativeRunId = (
        await pool.query<{ id: string }>(
          'SELECT id FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',
          [nativeSessionId]
        )
      ).rows[0]!.id;
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                'SELECT count(*)::int AS count FROM document_revisions WHERE tenant_id=$1 AND owner_user_id=$2',
                [person.tenantId, person.id]
              )
            ).rows[0].count,
          { timeout: 30000 }
        )
        .toBe(1)
        .catch(async (cause: unknown) => {
          throw new Error(
            JSON.stringify({
              calls: (await pool.query('SELECT capability_id,status,error,result FROM agent_calls'))
                .rows,
              tools: requests.map((request) =>
                (request.tools as { function: { name: string } }[] | undefined)?.map(
                  (tool) => tool.function.name
                )
              )
            }),
            { cause }
          );
        });
      // The document lands mid-run; the run itself settles a beat later.
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                `SELECT count(*)::int AS count FROM agent_runs
                 WHERE session_id=$1 AND status='succeeded'`,
                [nativeSessionId]
              )
            ).rows[0].count,
          { timeout: 30000 }
        )
        .toBe(1)
        .catch(async (cause: unknown) => {
          const runs = await pool.query(
            'SELECT id,status,failure,output FROM agent_runs WHERE session_id=$1',
            [nativeSessionId]
          );
          const calls = await pool.query(
            `SELECT id,kind,capability_id,status,error FROM agent_calls
             WHERE run_id=$1 ORDER BY created_at DESC LIMIT 10`,
            [nativeRunId]
          );
          const correlations = await pool.query(
            `SELECT call_id,provider_or_tool,dispatch_state,receipt_recorded_at
             FROM agent_call_correlations WHERE run_id=$1
             ORDER BY intent_recorded_at DESC LIMIT 10`,
            [nativeRunId]
          );
          const inputs = await pool.query(
            `SELECT input_id,session_event_seq,processed_event_seq,delivery_boundary
             FROM agent_run_inputs WHERE run_id=$1 LIMIT 10`,
            [nativeRunId]
          );
          throw new Error(
            `Native Office run failed to settle: ${JSON.stringify({ runs: runs.rows, calls: calls.rows, correlations: correlations.rows, inputs: inputs.rows, providerRequests: requests.length })}`,
            { cause }
          );
        });
      expect(
        (
          (
            await app.inject({
              url: `/api/v1/runs/${nativeRunId}/approvals`,
              headers: { cookie: person.cookie }
            })
          ).json().approvals ?? []
        ).filter((approval: { actionable?: boolean }) => approval.actionable)
      ).toEqual([]);
      // The Office call authorized through the roster and settled cleanly:
      // one succeeded native tool call on the session run, with the per-call
      // Cordis scope release confirmed by its owner (B05/V87 — the fact the
      // retired collaboration activity projection rendered as a section).
      expect(
        (
          await pool.query(
            `SELECT 1 FROM agent_calls c JOIN agent_runs n ON n.id=c.run_id
             WHERE n.session_id=$1 AND c.kind='tool' AND c.capability_id=$2 AND c.status='succeeded'`,
            [nativeSessionId, OFFICE_USE_CAPABILITY]
          )
        ).rowCount
      ).toBe(1);
      expect(
        (
          await pool.query<{ release: string }>(
            `SELECT result->'cordisScope'->>'release' AS release FROM agent_calls c
             JOIN agent_runs n ON n.id=c.run_id
             WHERE n.session_id=$1 AND c.kind='tool' AND c.capability_id=$2`,
            [nativeSessionId, OFFICE_USE_CAPABILITY]
          )
        ).rows[0]?.release
      ).toBe('confirmed');
      const correlation = (
        await pool.query<{
          id: string;
          kind: string;
          capability_id: string;
          task_id: string;
          generation: string;
          round: string;
        }>(
          `SELECT id,kind,capability_id,task_id,generation,input->>'round' AS round
           FROM agent_calls
           WHERE run_id IN (SELECT id FROM agent_runs WHERE session_id=$1)
             AND kind IN ('model','tool')
           ORDER BY (input->>'round')::int`,
          [nativeSessionId]
        )
      ).rows;
      // One ledger task carries the whole exchange: the model round that
      // triggers Office, its receipt, and the explicit completion round.
      expect(correlation.filter((row) => row.kind === 'model')).toHaveLength(3);
      expect(
        correlation
          .filter((row) => row.kind === 'tool')
          .map((row) => row.capability_id)
          .sort()
      ).toEqual(['agent.finish', 'office.use', 'tools.load']);
      expect(new Set(correlation.map((row) => row.task_id)).size).toBe(1);
      expect(new Set(correlation.map((row) => row.generation)).size).toBe(1);
      expect(
        (
          await pool.query<{ body: string }>(
            `SELECT concat(c.input::text, coalesce(c.result::text, ''), coalesce(c.error::text, '')) AS body
             FROM agent_calls c JOIN agent_runs n ON n.id=c.run_id
             WHERE n.session_id=$1`,
            [nativeSessionId]
          )
        ).rows
          .map((row) => row.body)
          .join('\n')
      ).not.toContain('protocol-fixture-key');
      // The native session path has already succeeded before any Agent
      // publication or tenant Agent-plugin installation exists.
      await installOffice(pool, person.tenantId);
      const alpha = await approvedOfficeAgent(pool, person.tenantId, person.id, 'personal-alpha');
      const docs = (
        await pool.query<{ document_id: string }>(
          'SELECT document_id FROM document_revisions WHERE tenant_id=$1 AND owner_user_id=$2',
          [person.tenantId, person.id]
        )
      ).rows;
      expect(docs).toHaveLength(1);
      const documentId = docs[0]!.document_id;
      const contents = await app.inject({
        url: `/api/v1/sessions/${nativeSessionId}/resource-content?${new URLSearchParams({
          resourceId: 'document:' + documentId,
          versionRef: 'v1'
        })}`,
        headers: { cookie: person.cookie }
      });
      expect(contents.statusCode, contents.body.slice(0, 180)).toBe(200);
      expect(contents.rawPayload.subarray(0, 2).toString()).toBe('PK');
      const inspect = await app.inject({
        method: 'POST',
        url: `${officePath}/inspect`,
        headers: { cookie: person.cookie },
        payload: { input: { documentId } }
      });
      expect(inspect.statusCode, inspect.body).toBe(200);
      const slideId = inspect.json().result.inspect.slides[0].slideId;
      const edit = await app.inject({
        method: 'POST',
        url: `${officePath}/transact`,
        headers: { cookie: person.cookie, 'idempotency-key': 'human-edit' },
        payload: {
          input: {
            documentId,
            baseVersion: 1,
            baseDigest: inspect.json().digest,
            commands: [{ type: 'setNotes', slideId, text: 'Human continued editing' }]
          }
        }
      });
      expect(edit.statusCode, edit.body).toBe(200);
      expect(edit.json().version).toBe(2);
      const exported = await app.inject({
        method: 'POST',
        url: `${officePath}/export`,
        headers: { cookie: person.cookie, 'idempotency-key': 'human-export' },
        payload: { input: { documentId, baseVersion: 2, baseDigest: edit.json().digest } }
      });
      expect(exported.statusCode, exported.body).toBe(200);
      expect(
        (
          await pool.query(
            "SELECT 1 FROM artifacts WHERE tenant_id=$1 AND created_by=$2 AND status='available' AND name=$3",
            [person.tenantId, person.id, exported.json().name]
          )
        ).rowCount
      ).toBe(1);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `${officePath}/inspect`,
            headers: { cookie: colleague.cookie },
            payload: { input: { documentId } }
          })
        ).statusCode
      ).toBe(404);

      // Continue from the human's latest revision. The explicit account grant
      // remains the permission decision; the tool still pins version and digest.
      officeOperation = {
        operation: 'transact',
        arguments: {
          documentId,
          baseVersion: 2,
          baseDigest: edit.json().digest,
          commands: [{ type: 'setNotes', slideId, text: 'Approved continuation after human edit' }]
        }
      };
      await submitSession('Update the notes on the human-edited document', nativeSessionId);
      const changeRunId = (
        await pool.query<{ id: string }>(
          'SELECT id FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',
          [nativeSessionId]
        )
      ).rows[0]!.id;
      await expect
        .poll(
          async () => {
            const url = `/api/v1/runs/${changeRunId}/approvals`;
            const headers = { cookie: person.cookie };
            const pending = (await app.inject({ url, headers })).json().approvals;
            for (const call of pending.filter((row: { actionable: boolean }) => row.actionable)) {
              expect(call.capabilityId).toBe(OFFICE_USE_CAPABILITY);
              expect(call.arguments).toMatchObject(officeOperation);
              const decided = await app.inject({
                method: 'POST',
                url: `${url}/${call.callId}`,
                headers,
                payload: { decision: 'approved', requestDigest: call.requestDigest }
              });
              expect(decided.statusCode, decided.body).toBe(200);
            }
            return (await pool.query('SELECT status FROM agent_runs WHERE id=$1', [changeRunId]))
              .rows[0]?.status;
          },
          { timeout: 30000 }
        )
        .toBe('succeeded');
      const authorizedEdit = await pool.query(
        'SELECT status,approval FROM agent_calls WHERE run_id=$1 AND capability_id=$2',
        [changeRunId, OFFICE_USE_CAPABILITY]
      );
      expect(authorizedEdit.rows).toHaveLength(1);
      expect(authorizedEdit.rows[0]).toMatchObject({
        status: 'succeeded',
        approval: { status: 'approved', decidedBy: person.id }
      });
      officeOperation = createOperation;

      const team = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/team-spaces',
          headers: { cookie: person.cookie },
          payload: { name: 'Research team' }
        })
      ).json();
      const invitation = (
        await app.inject({
          method: 'POST',
          url: `/api/v1/team-spaces/${team.id}/invitations`,
          headers: { cookie: person.cookie },
          payload: {}
        })
      ).json();
      const joined = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/team-spaces/invitations/accept',
          headers: { cookie: colleague.cookie },
          payload: { token: invitation.token }
        })
      ).json();
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/v1/team-spaces/${team.id}/members/${joined.contextId}/role`,
            headers: { cookie: person.cookie },
            payload: { role: 'owner' }
          })
        ).statusCode
      ).toBe(200);
      await model(team.id, true, team.contextId);
      await installOffice(pool, team.id);
      const sharedAgent = await approvedOfficeAgent(pool, team.id, team.contextId, 'shared-office');
      const sharedRelease = (
        await pool.query<{ id: string }>(
          `SELECT id FROM agent_releases
           WHERE tenant_id=$1 AND agent_id=$2 AND audience='store' AND channel='stable'`,
          [team.id, sharedAgent.agentId]
        )
      ).rows[0];
      const account = (
        await pool.query<{ account_id: string }>(
          `SELECT account_id FROM identity_account_memberships
           WHERE tenant_id=$1 AND user_id=$2 AND status='linked'`,
          [team.id, team.contextId]
        )
      ).rows[0];
      if (!sharedRelease || !account) throw new Error('Shared agent access fixture is incomplete');
      await pool.query(
        `INSERT INTO agent_center_grants(id,tenant_id,grant_key,provider,enabled,config)
         VALUES ($1,$2,$3,'native-agent',true,$4)
         ON CONFLICT (tenant_id,grant_key) DO UPDATE SET provider=EXCLUDED.provider,
           enabled=EXCLUDED.enabled,config=EXCLUDED.config,updated_at=now()`,
        [
          newEntityId(),
          team.id,
          sharedAgent.agentId,
          { releaseId: sharedRelease.id, visibility: { scope: 'tenant' } }
        ]
      );
      await pool.query(
        `INSERT INTO enterprise_resource_grants(
           id,tenant_id,kind,resource_id,resource_binding,scope,subject_id,granted_by_account_id
         ) VALUES ($1,$2,'Agent',$3,$3,'tenant',$2,$4)
         ON CONFLICT (tenant_id,kind,resource_id,scope,subject_id) WHERE revoked_at IS NULL
         DO NOTHING`,
        [newEntityId(), team.id, sharedAgent.agentId, account.account_id]
      );
      await pool.query(
        `INSERT INTO enterprise_resource_grants(
           id,tenant_id,kind,resource_id,scope,subject_id,granted_by_account_id
         ) VALUES ($1,$2,'Plugin',$3,'tenant',$2,$4)`,
        [
          newEntityId(),
          team.id,
          (
            await pool.query<{ id: string }>(
              `SELECT id FROM plugin_installations
               WHERE tenant_id=$1 AND package_id=(SELECT id FROM plugin_packages
                 WHERE tenant_id=$1 AND package_key='keeco-office') AND scope_kind='tenant'
               ORDER BY created_at DESC LIMIT 1`,
              [team.id]
            )
          ).rows[0]!.id,
          account.account_id
        ]
      );
      await app.close();
      built = undefined;
      worker = await composeExecutionWorker({
        permissionControl,
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
        context: new Context(),
        config,
        mountOffice: async (options) => {
          const scope = officeRoot.isolate('office');
          const fiber = scope.plugin(createOfficePlugin(options));
          officeFibers.add(fiber);
          await fiber;
          firstOfficeHost ??= scope.office as OfficeHost;
          return {
            host: scope.office,
            release: async () => {
              await fiber.dispose();
              officeFibers.delete(fiber);
            }
          };
        }
      });
      const ledger = new PgRunStore(pool);
      const principal = (tenantId: string, id: string): ExecutionPrincipal => ({
        tenantId,
        workspaceId: config.runtime.workspaceId,
        subject: { kind: 'user', id },
        source: 'http-session',
        delegatedBy: null
      });
      const submit = async (key: string, tenantId: string, id: string, agent: typeof alpha) => {
        const result = await worker!.service.submit(
          {
            idempotencyKey: key,
            prompt: 'Create a document',
            approvalMode: 'full_access',
            modelPreference: tenantId === person.tenantId ? 'office-model' : 'shared-office-model'
          },
          { principal: principal(tenantId, id), agent }
        );
        expect(result.outcome, JSON.stringify(result)).toBe('created');
        if (result.outcome !== 'created') throw new Error('Run refused');
        return result.run.id;
      };
      const settle = async (runId: string) => {
        for (let i = 0; i < 8; i++) {
          await worker!.runOnce();
          const run = await ledger.getRun(runId);
          if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) return run;
        }
        throw new Error('Worker run did not settle');
      };
      const nativePreflight = await worker.service.prepareModelSelection(
        {
          idempotencyKey: 'office-worker-native-probe',
          prompt: 'Create an Office document from the independent worker',
          tools: [OFFICE_USE_CAPABILITY]
        },
        { principal: principal(person.tenantId, person.id) }
      );
      expect(nativePreflight.outcome, JSON.stringify(nativePreflight)).toBe('resolved');
      // The worker-side native proof drives a unified Session through the
      // SAME production composition the CLI worker entry mounts
      // (createAgentRunSessionExecutionPort over this worker's own
      // AgentRunService), then this worker's dispatch pass converges the
      // session-bound run and its Office tool call.
      const sessionStore = pgSessionStore(pool);
      const sessionAdmission = new PgSessionAdmission(pool);
      const sessions = new SessionService({
        store: sessionStore,
        admission: sessionAdmission,
        execution: createAgentRunSessionExecutionPort({
          recordedResults: recordedResultFacts,
          session: { store: sessionStore, admission: sessionAdmission },
          runs: worker.service,
          runStore: ledger,
          workspaceId: config.runtime.workspaceId,
          nativeTools: [OFFICE_USE_CAPABILITY]
        }),
        kick: () => undefined
      });
      const workerDraft = await sessions.createDraft(person.tenantId, {
        type: 'human',
        id: person.id
      });
      const workerSubmitted = await sessions.submit(
        { tenantId: person.tenantId, workspaceId: config.runtime.workspaceId },
        { type: 'human', id: person.id },
        {
          submissionToken: workerDraft.submissionToken,
          kind: 'advance',
          text: 'Create an Office document from the independent worker'
        }
      );
      expect(workerSubmitted).toMatchObject({ ok: true });
      if (!workerSubmitted.ok) throw new Error('Worker session refused');
      const workerSession = { id: workerSubmitted.sessionId };
      const workerRunId = (
        await pool.query<{ id: string }>(
          'SELECT id FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',
          [workerSession.id]
        )
      ).rows[0]!.id;
      // The worker session runs under the same on-demand approval default:
      // the owning human decides the office mutation through the ledger's
      // approval face (the same decide the HTTP route drives), then this
      // worker's dispatch pass converges the approved call.
      const settleSession = async () => {
        for (let i = 0; i < 8; i++) {
          await worker!.runOnce();
          const run = await ledger.getRun(workerRunId);
          if (run && ['succeeded', 'failed', 'canceled'].includes(run.status)) return run;
          const asked = (await ledger.listCalls(workerRunId)).find(
            (call) => call.approval?.status === 'pending'
          );
          if (run?.status === 'running' && asked?.approval) {
            const decided = await ledger.decideApproval({
              runId: workerRunId,
              callId: asked.id,
              decision: 'approved',
              requestDigest: approvalDigest(run, asked),
              principal: principal(person.tenantId, person.id),
              now: new Date()
            });
            expect(decided.outcome).toBe('decided');
          }
        }
        throw new Error('Worker session run did not settle');
      };
      expect((await settleSession()).status).toBe('succeeded');
      const officeCalls = await pool.query(
        'SELECT capability_id,status FROM agent_calls WHERE run_id=$1',
        [workerRunId]
      );
      expect(officeCalls.rows).toContainEqual({
        capability_id: OFFICE_USE_CAPABILITY,
        status: 'succeeded'
      });
      const sharedRun = await submit('shared-worker', team.id, team.contextId, sharedAgent);
      expect((await settle(sharedRun)).status).toBe('succeeded');
      const teamRevisions = await pool.query(
        'SELECT tenant_id,owner_user_id,document_id FROM document_revisions WHERE tenant_id=$1',
        [team.id]
      );
      expect(
        teamRevisions.rows,
        JSON.stringify({ requests, run: await ledger.getRun(sharedRun) })
      ).toHaveLength(1);
      const pending = await submit('departed-worker', team.id, team.contextId, sharedAgent);
      const accounts = new AccountIdentityService(pool, {
        sessionTtlMs: 3600000,
        rememberMeTtlMs: 3600000,
        throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60000 })
      });
      const authentication = (await accounts.resolve(
        person.cookie.slice(person.cookie.indexOf('=') + 1)
      ))!.authentication;
      await new AccountParticipationService(pool).leave(authentication, team.contextId);
      const callsBeforeDeparture = requests.length;
      expect((await settle(pending)).status).toBe('failed');
      expect(requests).toHaveLength(callsBeforeDeparture);
      const personalRun = await submit(
        'personal-after-departure',
        person.tenantId,
        person.id,
        alpha
      );
      expect((await settle(personalRun)).status).toBe('succeeded');
      for (const tenantId of [person.tenantId, team.id]) {
        const completedCalls = (
          await pool.query(
            "SELECT count(*)::int AS n FROM agent_calls c JOIN agent_runs r ON r.id=c.run_id WHERE r.tenant_id=$1 AND c.kind='model' AND c.status='succeeded'",
            [tenantId]
          )
        ).rows[0].n;
        expect(completedCalls).toBeGreaterThan(0);
        // Session title generation is also metered, but is not an Agent ledger call.
        const receipts = (
          await pool.query<{
            request_id: string;
            logical_request_id: string | null;
            model_id: string;
            funding_kind: string;
          }>(
            'SELECT request_id,logical_request_id,model_id,funding_kind FROM usage_events WHERE tenant_id=$1',
            [tenantId]
          )
        ).rows;
        expect(
          receipts.filter((row) => row.logical_request_id?.startsWith('attempt:'))
        ).toHaveLength(completedCalls);
        expect(
          receipts.every(
            (row) =>
              row.model_id === (tenantId === team.id ? 'shared-office-model' : 'office-model') &&
              row.funding_kind === (tenantId === team.id ? 'enterprise' : 'account')
          )
        ).toBe(true);
        const traces = (
          await pool.query<{ request_id: string }>(
            "SELECT request_id FROM request_traces WHERE tenant_id=$1 AND status='succeeded'",
            [tenantId]
          )
        ).rows;
        expect(traces.map((row) => row.request_id).sort()).toEqual(
          receipts.map((row) => row.request_id).sort()
        );
      }
      expect((await pool.query('SELECT count(*)::int AS n FROM usage_events')).rows[0].n).toBe(
        requests.length
      );
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM usage_events WHERE coalesce(logical_request_id,request_id) NOT LIKE 'attempt:%'"
          )
        ).rows[0].n
      ).toBe(
        requests.filter((request) => !(request.tools as unknown[] | undefined)?.length).length
      );

      expect(
        (
          await pool.query(
            'SELECT version FROM document_revisions WHERE tenant_id=$1 AND document_id=$2 ORDER BY version',
            [person.tenantId, documentId]
          )
        ).rows.map((row) => Number(row.version))
      ).toEqual([1, 2, 3]);
      await worker.close();
      expect(firstOfficeHost?.released).toBe(true);
      expect(officeFibers.size).toBe(0);
      worker = undefined;
      const noOffice = await composeExecutionWorker({
        permissionControl,
        modelProviderFetch: createModelProviderFetch({ allowPrivate: true }),
        context: new Context(),
        config: configSchema.parse({ ...config, artifacts: null })
      });
      try {
        const refused = await noOffice.service.submit(
          { idempotencyKey: 'no-office-plane', prompt: 'Create' },
          { principal: principal(person.tenantId, person.id), agent: alpha }
        );
        expect(refused).toMatchObject({ outcome: 'refused', reason: 'unknown_capability' });
      } finally {
        await noOffice.close();
      }
    } finally {
      await worker?.close();
      await Promise.allSettled([...officeFibers].map((fiber) => fiber.dispose()));
      await built?.app.close();
      await new Promise<void>((done, reject) =>
        provider.close((error) => (error ? reject(error) : done()))
      );
      await dropTestSchema(pool, schema);
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 120000);
});

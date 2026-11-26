import { nativeBundleFiles } from './helpers/native-bundle-fixture.js';
/**
 * Cordis business acceptance over the unified neutral Session surface
 * (US11: migrated off the retired assistant HTTP face): import a
 * model-consuming Cordis tool, select it in a session, observe the run,
 * upgrade and roll back the same installation — against the real PostgreSQL
 * ledger.
 *
 * Skips silently unless .local/test-database.yaml exists (repo convention).
 */
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { SESSION_TITLE_INSTRUCTION } from '@keeco/execution-plane';
import { DEFAULT_SESSION_TITLE } from '@keeco/plugins/sessions';
import { configSchema, loadConfig } from '@keeco/config';
import { createModelProviderFetch } from '@keeco/model-gateway';
import { createPool, migrate } from '@keeco/storage';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { executionPreferenceProfile } from './fixtures/model-parameters.js';
import {
  baseNode,
  definition,
  edge,
  end,
  literal,
  start
} from './helpers/graph-driver-fixtures.js';

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const value = response.headers['set-cookie'];
  if (!value) throw new Error('Expected authenticated session');
  return (Array.isArray(value) ? value : [value])
    .map((cookie) => String(cookie).split(';')[0])
    .join('; ');
}

function listen(server: Server): Promise<string> {
  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('fixture socket missing'));
        return;
      }
      done(`http://127.0.0.1:${address.port}`);
    });
  });
}

function closeFixture(server: Server) {
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
}

async function world() {
  const loaded = await loadConfig(configPath);
  if (!loaded.database) throw new Error('Integration database required');
  const schema = `assistant_e2e_${randomBytes(8).toString('hex')}`;
  const database = boundedTestDatabase(loaded.database, schema);
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  const directory = await mkdtemp(join(tmpdir(), 'cordis-business-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const appConfig = configSchema.parse({
    database,
    artifacts: { directory },
    identity: { cookieName: schema },
    logging: { level: 'silent' },
    secrets: { masterKey: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' }
  });
  const options = { modelProviderFetch: createModelProviderFetch({ allowPrivate: true }) };
  let { app } = await buildApp(appConfig, options);
  const restart = async () => {
    await app.close();
    ({ app } = await buildApp(appConfig, options));
    await app.ready();
  };
  cleanup.push(() => app.close());
  async function register(name: string) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: `${name}@example.test`, password: 'personal-password-123' }
    });
    expect(response.statusCode, response.body).toBe(201);
    const cookie = cookieOf(response);
    const me = (await app.inject({ url: '/api/v1/me', headers: { cookie } })).json<{
      id: string;
      tenantId: string;
    }>();
    return { cookie, id: me.id, tenantId: me.tenantId };
  }
  /** Personal-scope model pointing at the fixture provider (person-document pattern). */
  async function seedModel(person: { cookie: string; id: string }, baseUrl: string) {
    const headers = { cookie: person.cookie };
    const connection = await app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=own',
      headers,
      payload: {
        providerKey: 'assistant-fixture',
        name: 'Assistant fixture',
        baseUrl: `${baseUrl}/v1`,
        apiKey: 'assistant-fixture-key'
      }
    });
    expect(connection.statusCode, connection.body).toBe(201);
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/models?scope=own',
      headers,
      payload: {
        providerId: (connection.json() as { data: { id: string } }).data.id,
        modelId: 'assistant-fixture',
        upstreamModelId: 'fixture',
        name: 'Assistant fixture'
      }
    });
    expect(created.statusCode, created.body).toBe(201);
    const preferred = await app.inject({
      method: 'POST',
      url: '/api/v1/models/preference/update',
      headers,
      payload: { modelScope: 'personal', defaultModelId: 'assistant-fixture' }
    });
    expect(preferred.statusCode, preferred.body).toBe(200);
    return created.json().data;
  }
  // US11: the driver rides the unified neutral Session surface
  // (/api/v1/session-drafts + /api/v1/session-inputs) — the assistant HTTP
  // face is retired. Settled-output and sealed-binding assertions read the
  // same durable facts the surface itself reads (agent_runs, session_inputs).
  const newDraft = async (cookie: string) => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/session-drafts',
      headers: { cookie },
      payload: {}
    });
    expect(response.statusCode, response.body).toBe(201);
    return (response.json() as { submissionToken: string }).submissionToken;
  };
  const send = (
    cookie: string,
    body: {
      submissionToken: string;
      sessionId?: string;
      text: string;
      plugins: { installationId: string; controlVersion: number; operations: string[] }[];
      queued?: boolean;
      targetRunId?: string;
      modelId?: string;
      executionOptions?: { preset: 'code-review' };
    }
  ) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/session-inputs',
      headers: { cookie },
      payload: {
        submissionToken: body.submissionToken,
        ...(body.sessionId ? { sessionId: body.sessionId } : {}),
        kind: body.queued ? 'queue' : 'advance',
        text: body.text,
        plugins: body.plugins,
        ...(body.targetRunId ? { targetRunId: body.targetRunId } : {}),
        ...(body.executionOptions ? { executionOptions: body.executionOptions } : {}),
        ...(body.modelId ? { modelId: body.modelId } : {})
      }
    });
  /** Latest run row for a session: the durable settle/output authority. */
  const lastRunOf = async (sessionId: string) => {
    const row = (
      await pool.query(
        'SELECT id,status,output FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',
        [sessionId]
      )
    ).rows[0];
    return row as { id: string; status: string; output: unknown } | undefined;
  };
  type SealedBinding = {
    tools?: {
      capability?: string;
      plugin?: unknown;
      cordis?: unknown;
      sessionPlugin?: unknown;
    }[];
    sessionPreset?: { id?: string };
  };
  const sealedBinding = async (inputId: string): Promise<SealedBinding | undefined> => {
    const row = (
      await pool.query('SELECT authority_ceiling FROM session_inputs WHERE id=$1', [inputId])
    ).rows[0];
    return (row?.authority_ceiling as { executionBinding?: SealedBinding } | undefined)
      ?.executionBinding;
  };
  /**
   * Sealed plugin tools on a session input's authority ceiling. Session plugin
   * tools ride any of the plugin, cordis or sessionPlugin keys — each is a
   * plugin grant, so the queue assertion must see all three.
   */
  const sealedPluginTools = async (inputId: string) => {
    const tools = (await sealedBinding(inputId))?.tools ?? [];
    return tools.filter((tool) => tool.plugin || tool.cordis || tool.sessionPlugin);
  };
  return {
    get app() {
      return app;
    },
    restart,
    pool,
    schema,
    register,
    seedModel,
    newDraft,
    send,
    lastRunOf,
    sealedBinding,
    sealedPluginTools
  };
}

describePg('authenticated Cordis business acceptance', () => {
  it('wakes editor debug executions immediately through the production composition', async () => {
    const w = await world();
    const person = await w.register('workflow-debug-owner');
    const call = async (url: string, payload: Record<string, unknown>) => {
      const response = await w.app.inject({
        method: 'POST',
        url,
        headers: { cookie: person.cookie },
        payload
      });
      expect(response.statusCode, response.body).toBeLessThan(300);
      return response.json();
    };
    const spec = definition([start(), end(literal('debug completed'))], [edge('start', 'end')]);
    spec.evaluationPolicy.requiredSuites = [];
    const workflow = await call('/api/v1/workflows', { name: 'Debug wake regression', spec });
    const snapshot = await call(`/api/v1/workflows/debug-snapshots?workflowId=${workflow.id}`, {});
    const revision = await call(
      `/api/v1/workflows/debug-snapshots/runtime-revisions?workflowId=${workflow.id}&workflowAuthoringSnapshotId=${snapshot.id}`,
      {}
    );
    const execution = await call(
      `/api/v1/workflows/debug-runtime-revisions/executions?workflowId=${workflow.id}&workflowDebugRuntimeRevisionId=${revision.id}`,
      { payload: 'debug input' }
    );
    // No explicit pump and far below the production 60-second recovery tick.
    await expect
      .poll(
        async () =>
          (
            await w.pool.query('SELECT status FROM workflow_executions WHERE id=$1', [
              execution.executionId
            ])
          ).rows[0]?.status,
        { timeout: 5000 }
      )
      .toBe('succeeded');
    const facts = (
      await w.pool.query(
        'SELECT r.session_id,r.output FROM workflow_executions e JOIN agent_runs r ON r.id=e.agent_run_id WHERE e.id=$1',
        [execution.executionId]
      )
    ).rows[0];
    expect(facts.session_id).toBeTruthy();
    expect(JSON.stringify(facts.output)).toContain('debug completed');
    expect(
      (
        await w.pool.query(
          "SELECT payload->>'text' AS text FROM session_events WHERE session_id=$1 AND type='history.user_message'",
          [facts.session_id]
        )
      ).rows
    ).toEqual([{ text: 'debug input' }]);
    const detail = () =>
      w.app.inject({
        url: `/api/runtime/v1/executions/detail?executionID=${execution.executionId}`,
        headers: { cookie: person.cookie }
      });
    expect((await detail()).json().sessionId).toBe(facts.session_id);
    await w.pool.query(
      "UPDATE session_memberships SET status='removed' WHERE session_id=$1 AND principal_id=$2",
      [facts.session_id, person.id]
    );
    expect((await detail()).json().sessionId).toBeUndefined();
    // Allow full host/database setup under the complete integration suite;
    // the production wake itself still must satisfy the 5-second poll above.
  }, 60_000);

  it('imports a model-consuming Cordis tool, selects it in a session, observes the run, upgrades and rolls back the same installation', async () => {
    const w = await world();
    const person = await w.register('cordis-owner');
    const requests: Record<string, unknown>[] = [];
    let queueHeadAtProvider = false;
    let releaseQueue!: () => void;
    const queueGate = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    let restrictedHeadAtProvider = false;
    let releaseRestricted!: () => void;
    const restrictedGate = new Promise<void>((resolve) => {
      releaseRestricted = resolve;
    });
    const provider = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const body = JSON.parse(raw);
      res.setHeader('content-type', 'application/json');
      requests.push(body);
      const inner = JSON.stringify(body.messages).includes('INNER_REQUEST');
      const lastUser = body.messages.findLastIndex((m: { role: string }) => m.role === 'user');
      const titleRequest = body.messages.some(
        (m: { role: string; content: string }) =>
          m.role === 'system' && m.content.includes(SESSION_TITLE_INSTRUCTION)
      );
      // Title generation also carries the first input. Only the actual tool run
      // may open this barrier, once it has passed the live context checks.
      if (body.tools?.length && String(body.messages[lastUser]?.content).includes('QUEUE_HEAD')) {
        queueHeadAtProvider = true;
        await queueGate;
      }
      if (
        body.tools?.length &&
        String(body.messages[lastUser]?.content).includes('RESTRICTED_HEAD')
      ) {
        restrictedHeadAtProvider = true;
        await restrictedGate;
      }
      const results = body.messages
        .slice(lastUser + 1)
        .filter((m: { role: string }) => m.role === 'tool');
      const result = results.find(
        (m: { tool_call_id?: string }) => m.tool_call_id === 'native-call'
      );
      const discovery = body.tools?.find((entry: { function: { name: string } }) =>
        ['tools_load', 'tools.load'].includes(entry.function.name)
      );
      const searched = results.some(
        (m: { tool_call_id?: string }) => m.tool_call_id === 'discover-consult'
      );

      const tool = body.tools?.find((t: { function: { name: string } }) =>
        t.function.name.includes('native')
      );
      const finish = body.tools?.find((entry: { function: { name: string } }) =>
        ['agent_finish', 'agent.finish'].includes(entry.function.name)
      );
      const finalMessage = (summary: string) =>
        finish
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'finish-request',
                  type: 'function',
                  function: {
                    name: finish.function.name,
                    arguments: JSON.stringify({ status: 'completed', summary })
                  }
                }
              ]
            }
          : { role: 'assistant', content: summary };
      const message = inner
        ? { role: 'assistant', content: 'INNER_RESULT' }
        : result
          ? finalMessage(`FINAL:${result.content}`)
          : tool
            ? {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'native-call',
                    type: 'function',
                    function: {
                      name: tool.function.name,
                      arguments: JSON.stringify({
                        operation: 'consult',
                        arguments: { text: 'hello' }
                      })
                    }
                  }
                ]
              }
            : discovery && !searched
              ? {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'discover-consult',
                      type: 'function',
                      function: {
                        name: discovery.function.name,
                        arguments: JSON.stringify({ query: 'Cordis 原生插件工具' })
                      }
                    }
                  ]
                }
              : finalMessage(titleRequest ? DEFAULT_SESSION_TITLE : 'NO_PLUGIN_SELECTED');
      res.end(
        JSON.stringify({
          choices: [
            { index: 0, message, finish_reason: 'tool_calls' in message ? 'tool_calls' : 'stop' }
          ],
          usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 }
        })
      );
    });
    const baseUrl = await listen(provider);
    closeFixture(provider);
    cleanup.push(async () => releaseQueue());
    cleanup.push(async () => releaseRestricted());
    const model = await w.seedModel(person, baseUrl);
    const headers = { cookie: person.cookie };
    const call = async (method: 'POST' | 'GET', url: string, payload?: Record<string, unknown>) => {
      const response = await w.app.inject({
        method,
        url,
        headers: {
          ...headers,
          'idempotency-key': randomBytes(12).toString('hex')
        },
        ...(payload ? { payload } : {})
      });
      expect(response.statusCode, response.body).toBeLessThan(300);
      return response.json();
    };
    const source = (
      version: string
    ) => `export default { name:'consult',inject:['tools','llm'],apply(ctx) {
      ctx.tools.register({name:'measure',description:'Measure input length',sideEffect:'none',parameters:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false},output:{schema:{type:'object',properties:{length:{type:'integer'}},required:['length']},render:(_,value)=>[{type:'text',text:JSON.stringify(value)}]},execute(args){return {length:args.text.length};}});
      ctx.tools.register({name:'consult',description:'Consult the governed model',sideEffect:'none',parameters:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false},output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},async execute(args,exec){
        let text=''; for await (const part of ctx.llm.stream({provider:exec.authority.modelProvider,model:exec.authority.modelIdentifier,messages:[{id:'inner',role:'user',content:[{type:'text',text:'INNER_REQUEST '+args.text}],source:{kind:'user'}}]})) if(part.type==='block-end' && part.block.type==='text') text+=part.block.text;
        return ${JSON.stringify(version + ':')}+text;
      }});
    }};`;
    let headDigest: string | undefined;
    const importBundle = async (
      name: string,
      version: string,
      code: string,
      entryId: string,
      expectedHeadDigest?: string
    ) => {
      const { revision } = await call('POST', '/api/v1/standard-plugins/imports', {
        format: 'bundle',
        idempotencyKey: `${name}:${version}`,
        ...(expectedHeadDigest ? { expectedHeadDigest } : {}),
        files: nativeBundleFiles(
          name,
          version,
          code,
          entryId,
          [
            {
              id: 'measure',
              title: 'Measure',
              description: 'Measure input length',
              output: {
                type: 'object',
                properties: { length: { type: 'integer' } },
                required: ['length']
              }
            },
            {
              id: 'consult',
              title: 'Consult',
              description: 'Consult the governed model',
              output: { type: 'string' }
            }
          ].map((op) => ({
            ...op,
            entry: entryId,
            kind: 'tool' as const,
            version: '1.0.0',
            effect: 'none' as const,
            permissions: [],
            input: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false
            }
          }))
        ).map((file) => ({
          path: file.path,
          contentBase64: file.bytes.toString('base64')
        }))
      });
      await call('POST', `/api/v1/standard-plugins/packages/${revision.packageId}/code-approval`, {
        digest: revision.digest,
        approved: true
      });
      return revision;
    };
    const importVersion = async (version: string) => {
      const revision = await importBundle(
        '@acceptance/consult',
        version,
        source(version),
        'consult',
        headDigest
      );
      headDigest = revision.digest;
      return revision;
    };
    const v1 = await importVersion('1.0.0');
    const installed = await call('POST', '/api/v1/standard-plugins/installations', {
      packageId: v1.packageId,
      idempotencyKey: 'consult-install'
    });
    const id = installed.id;
    const enabled = await call('POST', `/api/v1/standard-plugins/installations/${id}/enable`, {
      expectedControlVersion: installed.controlVersion
    });
    expect(enabled.observedState).toBe('active');
    const toolCapability = 'plugin.native-' + id;
    const settings = await call('GET', '/api/v1/account/capability-authorizations');
    const tool = settings.capabilities.find((entry: { id: string }) => entry.id === toolCapability);
    expect(tool?.registered).toBe(true);
    await call('POST', '/api/v1/account/capability-settings/batch', {
      enabled: true,
      items: [
        {
          capability: toolCapability,
          revision: tool.settingsRevision,
          definitionDigest: tool.definitionDigest
        }
      ]
    });
    const selections = async () => {
      const catalog = await call('GET', '/api/runtime/v1/collaboration-plugins');
      const row = catalog.items.find(
        (r: { installationHandle: string }) => r.installationHandle === id
      );
      expect(row).toMatchObject({
        selectable: true,
        installationControlVersion: expect.any(Number)
      });
      return [
        {
          installationId: id,
          controlVersion: row.installationControlVersion,
          operations: ['consult']
        }
      ];
    };
    async function boundConsultOperations(inputId: string) {
      const tools = (await w.sealedPluginTools(inputId)) as { capability?: string }[];
      return tools.filter((tool) => tool.capability === toolCapability);
    }
    const run = async (plugins: Awaited<ReturnType<typeof selections>>, expected: string) => {
      const response = await w.send(person.cookie, {
        submissionToken: await w.newDraft(person.cookie),
        text: 'Use the consult plugin',
        plugins,
        ...(plugins.length ? {} : { executionOptions: { preset: 'code-review' as const } })
      });
      expect(response.statusCode, response.body).toBe(202);
      const accepted = response.json();
      await expect
        .poll(
          async () => {
            const row = await w.lastRunOf(accepted.sessionId);
            return row?.status === 'succeeded' ? JSON.stringify(row.output) : row?.status;
          },
          { timeout: 20000 }
        )
        .toContain(expected);
      expect(await boundConsultOperations(accepted.inputId)).toHaveLength(
        expected === 'NO_PLUGIN_SELECTED' ? 0 : 1
      );
      return accepted;
    };
    const first = await selections();
    await run(first, '1.0.0:INNER_RESULT');
    expect(requests.some((r) => JSON.stringify(r.messages).includes('INNER_REQUEST'))).toBe(true);
    // Parameter-profiled model: the tool invocation context must carry the
    // sealed modelParameterProfileDigest so the consult's governed in-tool
    // llm call clears the dispatch drift guard (catalog profile digest vs
    // the sealed one). Regression for the US14 drill finding where the
    // in-tool stream was silently empty against a profiled model.
    const profiledSeed = await w.app.inject({
      method: 'POST',
      url: '/api/v1/models?scope=own',
      headers: { cookie: person.cookie },
      payload: {
        providerId: model.providerId,
        modelId: 'assistant-fixture-profiled',
        upstreamModelId: 'fixture',
        name: 'Assistant fixture (profiled)',
        protocolCapabilities: { parameterProfile: executionPreferenceProfile }
      }
    });
    expect(profiledSeed.statusCode, profiledSeed.body).toBe(201);
    const profiledModel = profiledSeed.json().data;
    {
      const requestsBefore = requests.length;
      const response = await w.send(person.cookie, {
        submissionToken: await w.newDraft(person.cookie),
        text: 'Use the consult plugin with a parameter-profiled model',
        plugins: first,
        modelId: profiledModel.id
      });
      expect(response.statusCode, response.body).toBe(202);
      const session = response.json().sessionId;
      await expect
        .poll(
          async () => {
            const row = await w.lastRunOf(session);
            return row?.status === 'succeeded' ? JSON.stringify(row.output) : row?.status;
          },
          { timeout: 20000 }
        )
        .toContain('1.0.0:INNER_RESULT');
      expect(requests.length).toBeGreaterThan(requestsBefore);
      expect(
        requests
          .slice(requestsBefore)
          .some((r) => JSON.stringify(r.messages).includes('INNER_REQUEST'))
      ).toBe(true);
      expect(await w.sealedPluginTools(response.json().inputId)).toHaveLength(first.length);
    }
    // Queue admission freezes each input independently. An explicit empty
    // selection must suppress both the prior binding and ordinary defaults.
    const queueFirst = await w.send(person.cookie, {
      submissionToken: await w.newDraft(person.cookie),
      text: 'QUEUE_HEAD',
      plugins: first
    });
    expect(queueFirst.statusCode, queueFirst.body).toBe(202);
    const queueSession = queueFirst.json().sessionId;
    // The head seals the real admission product the queued turn inherits from;
    // an empty ceiling here would make the queued assertions vacuous.
    const headBinding = await w.sealedBinding(queueFirst.json().inputId);
    expect(headBinding?.tools?.map((tool) => tool.capability)).toContain(toolCapability);
    // The head must reach tool execution before submitting the next input.
    // Use the same dispatch budget as the other model-backed turns above.
    await expect.poll(() => queueHeadAtProvider, { timeout: 20000 }).toBe(true);
    const requestsBeforeQueue = requests.length;
    const queueNext = await w.send(person.cookie, {
      submissionToken: await w.newDraft(person.cookie),
      sessionId: queueSession,
      text: 'QUEUE_NEXT',
      plugins: [],
      queued: true
    });
    // A queued input is durably attached, not scheduled: the surface answers
    // 200 attached — 202 is reserved for a scheduled run (the
    // "202 scheduled / 200 attached" contract sessionApi documents).
    expect(queueNext.statusCode, queueNext.body).toBe(200);
    expect(queueNext.json().disposition).toBe('queued');
    releaseQueue();
    await expect
      .poll(
        async () =>
          (
            await w.pool.query('SELECT status, failure FROM agent_runs WHERE session_id=$1', [
              queueSession
            ])
          ).rows,
        { timeout: 15000 }
      )
      .toEqual([
        { status: 'succeeded', failure: null },
        { status: 'succeeded', failure: null }
      ]);
    const queueOutputs = (
      await w.pool.query('SELECT run_role,output FROM agent_runs WHERE session_id=$1', [
        queueSession
      ])
    ).rows;
    expect(queueOutputs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          run_role: 'root',
          output: expect.stringContaining('1.0.0:INNER_RESULT')
        }),
        expect.objectContaining({
          run_role: 'continuation',
          output: expect.stringContaining('NO_PLUGIN_SELECTED')
        })
      ])
    );
    // The queued turn seals no plugin tools at all — not just the consult
    // capability exercised above.
    expect(await w.sealedPluginTools(queueNext.json().inputId)).toEqual([]);
    // ...and the sealed admission is what actually reached the provider: the
    // continuation really ran, without ever discovering the plugin tool.
    const queueRequests = requests
      .slice(requestsBeforeQueue)
      .filter((body) => JSON.stringify(body.messages).includes('QUEUE_NEXT'));
    expect(queueRequests.length).toBeGreaterThan(0);
    // The provider never receives the plugin capability for the queued turn,
    // so the run cannot invoke it even though it still discovers host tools.
    expect(
      queueRequests.some((body) =>
        ((body.tools as { function?: { name?: string } }[] | undefined) ?? []).some((entry) =>
          [toolCapability, toolCapability.replace(/[^a-zA-Z0-9_-]/g, '_')].includes(
            entry.function?.name ?? ''
          )
        )
      )
    ).toBe(false);

    // A restricted capability preset keeps its ceiling on a queued turn that
    // clears the plugin selection: the sealed binding still pins the preset
    // instead of widening to every host tool.
    const restrictedHead = await w.send(person.cookie, {
      submissionToken: await w.newDraft(person.cookie),
      text: 'RESTRICTED_HEAD',
      plugins: [],
      executionOptions: { preset: 'code-review' }
    });
    expect(restrictedHead.statusCode, restrictedHead.body).toBe(202);
    // The restricted head must still be live when the next turn is queued;
    // otherwise the surface would schedule it instead of queueing it.
    await expect.poll(() => restrictedHeadAtProvider, { timeout: 20000 }).toBe(true);
    const restrictedRun = await w.lastRunOf(restrictedHead.json().sessionId);
    expect(restrictedRun?.id).toBeTruthy();
    const requestsBeforeRestrictedQueue = requests.length;
    const restrictedQueue = await w.send(person.cookie, {
      submissionToken: await w.newDraft(person.cookie),
      sessionId: restrictedHead.json().sessionId,
      targetRunId: restrictedRun!.id,
      text: 'RESTRICTED_QUEUE',
      plugins: [],
      queued: true
    });
    expect(restrictedQueue.statusCode, restrictedQueue.body).toBe(200);
    expect(restrictedQueue.json().disposition).toBe('queued');
    const restrictedHeadBinding = await w.sealedBinding(restrictedHead.json().inputId);
    const restrictedQueuedBinding = await w.sealedBinding(restrictedQueue.json().inputId);
    expect(restrictedHeadBinding?.sessionPreset?.id).toBe('code-review');
    expect(restrictedQueuedBinding?.sessionPreset?.id).toBe('code-review');
    expect(restrictedQueuedBinding?.tools?.length).toBeGreaterThan(0);
    const restrictedTools = restrictedQueuedBinding?.tools?.map((tool) => tool.capability);
    expect(restrictedTools).not.toContain('project.files.edit');
    expect(restrictedTools).not.toContain('project.process.run');
    expect(await w.sealedPluginTools(restrictedQueue.json().inputId)).toEqual([]);
    releaseRestricted();
    await expect
      .poll(
        async () =>
          (
            await w.pool.query('SELECT status, failure FROM agent_runs WHERE session_id=$1', [
              restrictedHead.json().sessionId
            ])
          ).rows,
        { timeout: 15000 }
      )
      .toEqual([
        { status: 'succeeded', failure: null },
        { status: 'succeeded', failure: null }
      ]);
    const restrictedQueueRequests = requests
      .slice(requestsBeforeRestrictedQueue)
      .filter((body) => JSON.stringify(body.messages).includes('RESTRICTED_QUEUE'));
    expect(restrictedQueueRequests.length).toBeGreaterThan(0);
    for (const body of restrictedQueueRequests) {
      const toolNames = ((body.tools as { function?: { name?: string } }[] | undefined) ?? []).map(
        (entry) => entry.function?.name ?? ''
      );
      expect(toolNames).not.toContain('project.files.edit');
      expect(toolNames).not.toContain('project_files_edit');
      expect(toolNames).not.toContain('project.process.run');
      expect(toolNames).not.toContain('project_process_run');
      expect(toolNames).not.toContain(toolCapability);
      expect(toolNames).not.toContain(toolCapability.replace(/[^a-zA-Z0-9_-]/g, '_'));
    }

    // Publish and trigger an Agent via the authenticated production launch surface.
    const plugin = (await call('GET', '/api/self/v1/plugins')).data.find(
      (p: { installationHandle: string }) => p.installationHandle === id
    );
    const modelRevision = await call(
      'POST',
      `/api/v1/models/${model.id}/publication-revisions`,
      {}
    );
    const dependencies = [
      { id: 'chat', kind: 'model', revisionDigest: modelRevision.revisionDigest },
      { id: plugin.pluginKey, kind: 'plugin', revisionDigest: plugin.definitionRevisionDigest }
    ];
    const bindings = [
      { id: 'consult-binding', pluginDependencyId: plugin.pluginKey, operations: ['consult'] }
    ];
    const selection = {
      selections: [
        {
          bindingId: 'consult-binding',
          package: {
            installationHandle: id,
            projectionDigest: plugin.projectionDigest,
            componentKey: plugin.componentKey,
            definitionRevisionDigest: plugin.definitionRevisionDigest
          }
        }
      ]
    };
    const agent = await call('POST', '/api/v1/agents', {
      name: 'Cordis accepted agent',
      spec: {
        apiVersion: 'agent.tlaic.io/v1alpha1',
        kind: 'Agent',
        metadata: { key: 'cordis-accepted', name: 'Cordis accepted agent' },
        instructions: { system: 'Use consult before answering.' },
        executionRequirements: {
          networkPolicy: 'isolated',
          deploymentTarget: 'platform',
          sandboxProvider: ''
        },
        dependencyRequirements: dependencies,
        pluginBindings: bindings,
        graph: { nodes: [], controlEdges: [] },
        triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
      }
    });
    const construction = await call(
      'POST',
      `/api/v1/agents/construction-runs?agentId=${agent.id}`,
      {
        expectedDraftVersion: 1,
        idempotencyKey: 'cordis-acceptance-build',
        source: { kind: 'native', version: 'native/v1', native: {} }
      }
    );
    const agentQuery = `agentId=${agent.id}&candidateId=${construction.candidateId}`;
    await call('POST', `/api/v1/agents/candidates/plugin-resolutions?${agentQuery}`, selection);
    const validations = await call(
      'POST',
      `/api/v1/agents/candidates/validations?${agentQuery}`,
      {}
    );
    expect(validations.every((v: { result: string }) => v.result === 'passed')).toBe(true);
    const admission = await call(
      'POST',
      `/api/v1/agents/candidates/admission-decisions?${agentQuery}`,
      {}
    );
    const storeRelease = await w.app.inject({
      method: 'POST',
      url: `/api/v1/agents/releases?agentId=${agent.id}`,
      headers,
      payload: { revisionId: admission.revision.id, channel: 'stable' }
    });
    expect(storeRelease.statusCode, storeRelease.body).toBe(403);
    expect(storeRelease.json().error.code).toBe('app_store_forbidden');
    const activation = await call('POST', '/api/v1/agents/personal-use-activation', {
      agentId: agent.id,
      revisionId: admission.revision.id
    });
    expect(activation.release.audience).toBe('personal');
    const launch = await call('POST', `/api/self/v1/agent-center/agents/launch?id=${agent.id}`, {});
    const executed = await call('POST', '/api/v1/agent-executions', {
      runtimeSessionId: launch.context.runtimeSessionId,
      triggerId: launch.context.triggerId,
      kind: 'conversation',
      requestKey: 'cordis-agent-execute',
      payload: { question: 'Use consult' }
    });
    const detail = await call('GET', `/api/v1/agent-executions/detail?executionID=${executed.id}`);
    await expect
      .poll(
        async () => {
          const result = await call('GET', `/api/v1/runs/${detail.nativeRunId}/approvals`);
          return result.approvals.find(
            (row: { capabilityId: string }) => row.capabilityId === toolCapability
          );
        },
        { timeout: 20000 }
      )
      .toMatchObject({
        status: 'approved',
        decidedBy: 'policy:persistent-grant',
        actionable: false,
        arguments: { operation: 'consult', arguments: { text: 'hello' } }
      });
    await expect
      .poll(
        async () =>
          (await call('GET', `/api/v1/agent-executions/detail?executionID=${executed.id}`)).status,
        { timeout: 20000 }
      )
      .toBe('succeeded');
    expect(
      JSON.stringify(
        await call('GET', `/api/v1/agent-executions/result?executionID=${executed.id}`)
      )
    ).toContain('1.0.0:INNER_RESULT');

    // A Workflow has its own candidate, provider sealing, publication and graph dispatch.
    const spec = definition(
      [
        start(),
        {
          ...baseNode('consult'),
          kind: 'PluginCall',
          config: { pluginCall: { pluginBindingId: 'consult-binding', operation: 'measure' } },
          inputs: [{ name: 'text', schemaRef: '#/schemas/text', expression: literal('workflow') }]
        },
        end()
      ],
      [edge('start', 'consult'), edge('consult', 'end')]
    );
    spec.dependencyRequirements = dependencies.filter(
      (d) => d.kind === 'plugin'
    ) as typeof spec.dependencyRequirements;
    spec.pluginBindings = [{ ...bindings[0]!, operations: ['measure'] }];
    spec.evaluationPolicy.requiredSuites = [];
    const workflow = await call('POST', '/api/v1/workflows', {
      name: 'Cordis acceptance workflow',
      spec
    });
    const candidate = await call(
      'POST',
      `/api/v1/workflows/candidates?workflowId=${workflow.id}`,
      {}
    );
    const wfQuery = `workflowId=${workflow.id}&candidateId=${candidate.candidate.id}`;
    await call('POST', `/api/v1/workflows/candidates/plugin-resolutions?${wfQuery}`, selection);
    const wfValidation = await call(
      'POST',
      `/api/v1/workflows/candidates/validations?${wfQuery}`,
      {}
    );
    expect(wfValidation.every((v: { result: string }) => v.result === 'passed')).toBe(true);
    const wfAdmission = await call(
      'POST',
      `/api/v1/workflows/candidates/admission-decisions?${wfQuery}`,
      {}
    );
    expect(wfAdmission.revision, JSON.stringify(wfAdmission)).toBeTruthy();
    await call('POST', `/api/v1/workflows/releases?workflowId=${workflow.id}`, {
      revisionId: wfAdmission.revision.id,
      channel: 'stable',
      environmentId: 'cordis-acceptance'
    });

    const wfExecution = await call('POST', '/api/runtime/v1/executions', {
      workflowId: workflow.id,
      payload: 'workflow input',
      deliveryKey: 'cordis-workflow-execute'
    });
    await expect
      .poll(
        async () =>
          ['succeeded', 'failed', 'cancelled'].includes(
            (await call('GET', `/api/runtime/v1/executions/detail?executionID=${wfExecution.id}`))
              .status
          ),
        { timeout: 20000 }
      )
      .toBe(true);
    const wfFinished = await call(
      'GET',
      `/api/runtime/v1/executions/detail?executionID=${wfExecution.id}`
    );
    expect(wfFinished.status, JSON.stringify(wfFinished)).toBe('succeeded');
    const workflowCall = (
      await w.pool.query(
        `SELECT c.result FROM agent_calls c JOIN workflow_executions e ON e.agent_run_id=c.run_id WHERE e.id=$1 AND c.kind='tool'`,
        [wfExecution.id]
      )
    ).rows;
    expect(workflowCall).toEqual([{ result: expect.objectContaining({ length: 8 }) }]);
    await run([], 'NO_PLUGIN_SELECTED');
    const foreign = await w.register('cordis-foreign');
    await w.seedModel(foreign, baseUrl);
    const denied = await w.send(foreign.cookie, {
      submissionToken: await w.newDraft(foreign.cookie),
      text: 'unauthorized',
      plugins: first
    });
    expect(denied.statusCode).toBeGreaterThanOrEqual(400);
    const v2 = await importVersion('2.0.0');
    const upgraded = await call('POST', `/api/v1/standard-plugins/installations/${id}/upgrade`, {
      targetPackageId: v2.packageId,
      expectedControlVersion: first[0]!.controlVersion
    });
    expect(upgraded.observedState).toBe('installed_disabled');
    await call('POST', `/api/v1/standard-plugins/installations/${id}/enable`, {
      expectedControlVersion: upgraded.controlVersion
    });
    const stale = await w.send(person.cookie, {
      submissionToken: await w.newDraft(person.cookie),
      text: 'stale',
      plugins: first.map((selection) => ({ ...selection, versionPolicy: 'pinned' }))
    });
    expect(stale.statusCode, stale.body).toBe(422);
    expect(stale.json().error.message).toBe('plugin_operation_revoked');
    await run(first, '2.0.0:INNER_RESULT');
    const second = await selections();
    await run(second, '2.0.0:INNER_RESULT');
    await w.restart();
    expect(await selections()).toEqual(second);
    await run(second, '2.0.0:INNER_RESULT');
    const restored = await call('POST', `/api/v1/standard-plugins/installations/${id}/upgrade`, {
      targetPackageId: v1.packageId,
      expectedControlVersion: second[0]!.controlVersion
    });
    expect(restored.observedState).toBe('installed_disabled');
    await call('POST', `/api/v1/standard-plugins/installations/${id}/enable`, {
      expectedControlVersion: restored.controlVersion
    });
    const third = await selections();
    await run(third, '1.0.0:INNER_RESULT');
    expect(
      (await call('GET', `/api/v1/standard-plugins/installations/${id}`)).installation.packageId
    ).toBe(v1.packageId);
    // New neutral Session must use the SAME sealed native authorization.
    const foreignDraft = await w.app.inject({
      method: 'POST',
      url: '/api/v1/session-drafts',
      headers: { cookie: foreign.cookie },
      payload: {}
    });
    expect(foreignDraft.statusCode).toBeLessThan(300);
    const foreignSubmit = await w.app.inject({
      method: 'POST',
      url: '/api/v1/session-inputs',
      headers: { cookie: foreign.cookie },
      payload: {
        submissionToken: foreignDraft.json().submissionToken,
        kind: 'advance',
        text: 'unauthorized native tool',
        plugins: third
      }
    });
    expect(foreignSubmit.statusCode).toBe(422);
    const sessionDraft = await call('POST', '/api/v1/session-drafts', {});
    const sessionBody = {
      submissionToken: sessionDraft.submissionToken,
      kind: 'advance',
      text: 'Use the consult plugin',
      plugins: third
    };
    const neutral = await call('POST', '/api/v1/session-inputs', sessionBody);
    await expect
      .poll(
        async () => {
          const row = (
            await w.pool.query(
              'SELECT status,output FROM agent_runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1',
              [neutral.sessionId]
            )
          ).rows[0];
          return row?.status === 'succeeded' ? row.output : row?.status;
        },
        { timeout: 20000 }
      )
      .toContain('1.0.0:INNER_RESULT');
    const acceptedAuthority = (
      await w.pool.query('SELECT authority_ceiling FROM session_inputs WHERE id=$1', [
        neutral.inputId
      ])
    ).rows[0].authority_ceiling;
    expect(
      acceptedAuthority.executionBinding.tools.some(
        (tool: { plugin?: { installationId: string } }) => tool.plugin?.installationId === id
      )
    ).toBe(true);
    const unselectedDraft = await call('POST', '/api/v1/session-drafts', {});
    const unselected = await call('POST', '/api/v1/session-inputs', {
      submissionToken: unselectedDraft.submissionToken,
      kind: 'advance',
      text: 'Use the consult plugin',
      executionOptions: { preset: 'code-review' },
      plugins: []
    });
    await expect
      .poll(
        async () =>
          (
            await w.pool.query('SELECT output FROM agent_runs WHERE session_id=$1', [
              unselected.sessionId
            ])
          ).rows[0]?.output,
        { timeout: 20000 }
      )
      .toContain('NO_PLUGIN_SELECTED');
    expect(await boundConsultOperations(unselected.inputId)).toHaveLength(0);
    await call('POST', `/api/v1/standard-plugins/installations/${id}/disable`, {
      expectedControlVersion: third[0]!.controlVersion
    });
    const withdrawn = await call('GET', '/api/v1/account/capability-authorizations');
    expect(
      withdrawn.capabilities.some(
        (entry: { id: string; registered: boolean }) =>
          entry.id === toolCapability && entry.registered
      )
    ).toBe(false);
    // Replaying an accepted token after disable returns its old receipt, never new authority.
    const replayed = await call('POST', '/api/v1/session-inputs', sessionBody);
    expect(replayed.inputId).toBe(neutral.inputId);
    expect(replayed.sessionId).toBe(neutral.sessionId);
    const disabledDraft = await call('POST', '/api/v1/session-drafts', {});
    const disabledSubmit = await w.app.inject({
      method: 'POST',
      url: '/api/v1/session-inputs',
      headers,
      payload: {
        submissionToken: disabledDraft.submissionToken,
        kind: 'advance',
        text: 'disabled native tool',
        plugins: third
      }
    });
    expect(disabledSubmit.statusCode).toBe(422);
    expect(
      (
        await w.pool.query(
          'SELECT count(*)::int AS n FROM session_submissions WHERE submission_token=$1',
          [disabledDraft.submissionToken]
        )
      ).rows[0].n
    ).toBe(0);
    const divergent = await w.send(person.cookie, {
      submissionToken: await w.newDraft(person.cookie),
      text: 'stale after disable',
      plugins: third
    });
    expect(divergent.statusCode).toBeGreaterThanOrEqual(400);
    expect(
      (await call('GET', `/api/v1/standard-plugins/installations/${id}`)).installation.observedState
    ).toBe('installed_disabled');
    await run([], 'NO_PLUGIN_SELECTED');
    // Includes multiple real application boots, package scans and an upgrade/rollback cycle.
  }, 180_000);
});

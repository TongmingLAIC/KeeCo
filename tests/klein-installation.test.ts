import type { Observation } from '@keeco/interaction-contracts';
import type { SessionPluginSelection } from '@keeco/contracts';
import { configSchema } from '@keeco/config';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { kleinAnalysisPending, kleinAnalysisTools } from '@keeco/plugins/klein/host/tools';
import { KleinWorkflowHost } from '@keeco/plugins/klein/host/workflow';
import { BrowserHumanPort } from '@keeco/plugins/browser';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { isolatedHostKey } from './helpers/isolated-host-key.js';
import { hostPluginBinding } from './helpers/host-plugin.js';
import { invokeNativePeerTool } from './helpers/native-peer-tool.js';

const workflowRoot = process.env.KLEIN_WORKFLOW_ROOT;
it.skipIf(!workflowRoot)(
  'compiles an evidence-backed task graph and verifies a human submission once in the installed plugin',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'klein-mcpworkflow-'));
    const source = join(root, 'records');
    const records = [{ title: 'Existing record' }];
    let nextIdentity: (() => Promise<void>) | undefined;
    const html = `<title>Records</title>
    <button id="show-tools" onclick="document.querySelector('#open-record').hidden=false">Show tools</button>
    <button id="open-record" hidden onclick="document.querySelector('#record').hidden=false">Open record</button>
    <form id="record"><label>Title<input name="title"></label><button type="button" id="save-record">Save</button></form>
    <button onclick="document.querySelector('input').value='Human record'; document.querySelector('#save-record').click()">Save example</button>
    <script>document.querySelector('#save-record').onclick=async()=>{await fetch('/records',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:document.querySelector('input').value})});};</script>`;
    let hideRecordForm = false;
    const site = createServer(async (req, res) => {
      if (req.url === '/') {
        res.setHeader('content-type', 'text/html');
        res.end(
          hideRecordForm ? html.replace('<form id="record">', '<form id="record" hidden>') : html
        );
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (req.url === '/me') {
        if (nextIdentity) {
          const wait = nextIdentity;
          nextIdentity = undefined;
          await wait();
        }
        res.end(JSON.stringify({ id: 1 }));
        return;
      }
      if (req.url === '/records' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        records.push(JSON.parse(Buffer.concat(chunks).toString()));
        res.end(JSON.stringify({ id: records.length - 1 }));
        return;
      }
      const record = records[Number(req.url?.match(/^\/records\/(\d+)$/)?.[1])];
      res.statusCode = record ? 200 : 404;
      res.end(JSON.stringify(record ?? {}));
    });
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    try {
      await mkdir(source);
      await writeFile(join(source, 'index.html'), html);
      await mkdir(join(source, 'api'));
      await writeFile(
        join(source, 'api/requests.ts'),
        [
          "import { client } from 'site-sdk';",
          "export const me = () => fetch('/me').then(r => r.json());",
          'export const get = (id: number) => client.get(`/records/${id}`);',
          'export const create = (data: { title: string }) => client.post("/records", data);'
        ].join('\n')
      );
      await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
      const port = (site.address() as { port: number }).port,
        url = 'http://127.0.0.1:' + port + '/';
      const runtime = await startPersonalLocal(
        configSchema.parse({
          personal: { dataRoot: join(root, 'data') },
          artifacts: { directory: join(root, 'attachments') },
          identity: {
            mode: 'local-default',
            localOrigin: 'http://127.0.0.1',
            cookieName: 'klein_trial'
          },
          browserUse: {
            launchRoot: join(root, 'browser'),
            headless: true,
            devServices: [port].map((port) => ({
              host: '127.0.0.1',
              port,
              label: 'Test directory'
            }))
          },
          logging: { level: 'error' }
        }),
        {
          admissionRuns: true,
          userTerminalHome: join(root, 'home'),
          hostKey: { ...isolatedHostKey(), chooseProjectDirectory: async () => source },
          kleinToolchain: {
            workflowRoot: workflowRoot!,
            ...(process.env.KLEIN_PYTHON ? { python: process.env.KLEIN_PYTHON } : {})
          }
        }
      );
      host = runtime;
      const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'klein-trial-test' });
      const headers = {
        host: '127.0.0.1',
        origin: 'http://127.0.0.1',
        cookie: 'klein_trial=' + boot.token
      };
      const api = async (url: string, payload?: object) => {
        const response = await runtime.app.inject({
          url,
          headers,
          ...(payload ? { method: 'POST', payload } : {})
        });
        expect(response.statusCode, response.body).toBeLessThan(300);
        return response.json();
      };
      const plugin = async (
        key: string
      ): Promise<{ selection: SessionPluginSelection; browserStartUrl?: string }> =>
        (await api('/api/v1/session-plugins')).items.find(
          (item: { packageKey: string }) => item.packageKey === key
        );
      const chosen = await api('/api/v1/projects/local-folder/choose', {});
      const { project } = await api('/api/v1/projects/local-folder/create', {
        name: 'Contact directory',
        selectionToken: chosen.selection.token,
        commandKey: 'source'
      });
      const { installationId } = await hostPluginBinding(runtime, 'klein');
      expect((await api('/api/v1/ui-plugins')).bindings).toContainEqual(
        expect.objectContaining({ pluginKey: 'keeco.klein', active: true })
      );
      const { selection: author } = await plugin('klein');
      let sessionId: string | undefined;
      let lastRun = '';
      const invoke = (name: string, args: object) =>
        invokeNativePeerTool(
          {
            runtime,
            headers,
            ...(sessionId ? { sessionId } : { projectId: project.id }),
            installationId,
            plugins: [{ ...author, operations: [...new Set([name, 'klein.draft'])] }]
          },
          name,
          args,
          (runId, id) => {
            lastRun = runId;
            sessionId = id;
          }
        );
      // What the host asks before it offers the project file tools to a run of this session.
      const analysisPending = async () =>
        kleinAnalysisPending(
          (await runtime.runs!.store.getRun(lastRun))!.binding,
          await runtime.runs!.store.listSessionNativeToolCalls!(lastRun, kleinAnalysisTools)
        );

      // Nothing is validated or compiled before the static analysis has run for the project.
      expect(await invoke('klein.validate', { workflowDirectory: 'klein/records' })).toMatchObject({
        status: 'analysis_required',
        next: { tool: 'klein.draft' }
      });
      expect(await analysisPending()).toBe(true);
      const extracted = (await invoke('klein.inspect', { discover: true })) as {
        tools: { name: string; runtime: { entry: { request: { path: string } } } }[];
      };
      expect(extracted).toMatchObject({
        coverage: expect.any(Object),
        interfaces: expect.arrayContaining([
          expect.objectContaining({ method: 'GET', path: '/me', status: 'callable' })
        ])
      });
      // The compiler's tool reaches the author with the entry the runtime accepts.
      const identity = extracted.tools.find(({ runtime }) => runtime.entry.request.path === '/me')!;
      expect(identity.runtime).toEqual({
        entry: { name: identity.name, request: { method: 'GET', path: '/me' } },
        reads: true,
        blocking: [],
        compatible: true
      });
      const draftTask = {
        id: 'records.create',
        description: 'Create a record',
        identity: { method: 'GET', path: '/me' },
        steps: [
          {
            id: 'record',
            type: 'form',
            operation: { method: 'POST', path: '/records' },
            fields: { title: { schema: { type: 'string' }, intent: 'confirm' } },
            verify: {
              operation: { method: 'GET', path: '/records/{id}' },
              arguments: { id: { from: 'receipt', path: '/id' } },
              pointer: '',
              equals: { title: '/title' }
            }
          }
        ]
      };
      const draft = (await invoke('klein.draft', { sourceRoots: ['api'], task: draftTask })) as {
        workflow: { nodes: { tool: string; verify: { tool: string } }[] };
        catalog: { tools: { name: string; request: object }[] };
        evidence: { items: { id: string }[]; schema: string };
        evidenceRefs: Record<string, string[]>;
        identityTool: string;
      };
      expect(draft).toMatchObject({
        status: 'awaiting_evidence',
        validation: { status: 'awaiting_proposal', errors: [] },
        workflow: {
          nodes: [
            { arguments: { body: { object: { title: { from: 'fields', path: '/title' } } } } }
          ]
        },
        missing: expect.arrayContaining([
          expect.objectContaining({
            node: 'record',
            kind: 'request',
            reason: 'request_contract_unconfirmed',
            locations: [expect.objectContaining({ path: 'api/requests.ts', start: 4 })]
          }),
          expect.objectContaining({ node: 'record', kind: 'page' }),
          expect.objectContaining({ node: 'record', kind: 'network', path: '/records/{id}' })
        ])
      });
      expect(draft.evidenceRefs.record?.length).toBeGreaterThan(0);
      const unresolved = structuredClone(draftTask);
      unresolved.steps[0]!.operation.path = '/unknown';
      expect(await invoke('klein.draft', { sourceRoots: ['api'], task: unresolved })).toMatchObject(
        {
          status: 'incomplete_draft',
          validation: { status: 'invalid' },
          missing: expect.arrayContaining([
            expect.objectContaining({
              node: 'record',
              kind: 'request',
              reason: 'request_unresolved'
            })
          ])
        }
      );
      const { resourceId } = await api('/api/v1/interactions/resources', {
        kind: 'browser',
        sessionId,
        url
      });
      const route = '/api/v1/interactions/' + resourceId;
      await api(route + '/resume', {});
      // A session with a single open website tab does not have to name it. Without reads the
      // observation is the page evidence item itself.
      expect(await invoke('klein.observe', { nodeId: 'record' })).toMatchObject({
        id: 'page-record',
        kind: 'page',
        node_id: 'record'
      });
      const observed = (await invoke('klein.observe', {
        nodeId: 'record',
        resourceId,
        entrances: ['#show-tools', '#open-record'],
        triggers: ['#save-record'],
        reads: [
          { tool: 'me', request: { method: 'GET', path: '/me' } },
          { tool: 'read', request: { method: 'GET', path: '/records/{id}' }, arguments: { id: 0 } }
        ]
      })) as { page: unknown; network: unknown[] };
      const reader = draft.workflow.nodes[0]!.verify.tool;
      const draftObserved = (await invoke('klein.observe', {
        nodeId: 'record',
        reads: draft.catalog.tools
          .filter(({ name }) => name === draft.identityTool || name === reader)
          .map(({ name, request }) => ({
            tool: name,
            request,
            ...(name === reader && { arguments: { id: 0 } })
          }))
      })) as { page: { id: string }; network: { id: string }[] };
      const draftInputs = {
        workflow: draft.workflow,
        catalog: draft.catalog,
        evidence: {
          ...draft.evidence,
          items: [...draft.evidence.items, draftObserved.page, ...draftObserved.network]
        },
        proposal: {
          bindings: {
            schema: 'mcp.bindings/2',
            identity: { tool: draft.identityTool, pointers: ['/id'] },
            nodes: {
              record: {
                page: { path: '/' },
                driver: 'native-form',
                form: '#record',
                fields: { title: { selector: 'input[name="title"]', codec: 'string' } }
              }
            }
          },
          evidence_refs: {
            identity: ['network-' + draft.identityTool],
            record: [...draft.evidenceRefs.record!, draftObserved.page.id, 'network-' + reader]
          }
        }
      };
      expect(await invoke('klein.validate', draftInputs)).toMatchObject({ status: 'valid' });
      expect(
        await invoke('klein.compile', { ...draftInputs, packageKey: 'records-draft' })
      ).toMatchObject({
        compiledPluginId: expect.any(String),
        tools: ['run_workflow'],
        validation: 'requires_live_acceptance',
        // Every interface of this draft came out of the static analysis.
        interfaces: [
          { tool: draft.identityTool, origin: 'compiled' },
          { tool: draft.workflow.nodes[0]!.tool, origin: 'drafted' },
          { tool: reader, origin: 'drafted' }
        ]
      });
      const workflow = {
        schema: 'mcp.workflow/2',
        id: 'records.create',
        description: 'Create a record',
        input_schema: { type: 'object', properties: { title: { type: 'string' } } },
        nodes: [
          {
            id: 'record',
            type: 'form',
            tool: 'create',
            fields: { title: { schema: { type: 'string' }, intent: 'confirm' } },
            input: { title: { from: 'input', path: '/title' } },
            arguments: { title: { from: 'fields', path: '/title' } },
            verify: {
              tool: 'read',
              arguments: { id: { from: 'receipt', path: '/id' } },
              pointer: '',
              equals: { title: '/title' }
            }
          }
        ]
      };
      const catalog = {
        tools: [
          { name: 'me', request: { method: 'GET', path: '/me' } },
          {
            name: 'create',
            request: { method: 'POST', path: '/records', body: { title: { arg: 'title' } } }
          },
          { name: 'read', request: { method: 'GET', path: '/records/{id}' } }
        ]
      };
      const evidence = {
        schema: 'mcp.graph-evidence/2',
        items: [
          observed.page,
          ...observed.network,
          {
            kind: 'source',
            id: 'source',
            path: 'index.html',
            text: html,
            sha256: createHash('sha256').update(html).digest('hex')
          }
        ]
      };
      const proposal = {
        bindings: {
          schema: 'mcp.bindings/2',
          identity: { tool: 'me', pointers: ['/id'] },
          nodes: {
            record: {
              page: { path: '/', open: ['#show-tools', '#open-record'] },
              driver: 'ajax-button',
              form: '#record',
              submitter: '#save-record',
              fields: { title: { selector: 'input[name="title"]', codec: 'string' } }
            }
          }
        },
        evidence_refs: {
          identity: ['network-me'],
          record: ['source', 'page-record', 'network-read']
        }
      };
      // A Coding session keeps the task in the project and converges with klein.validate.
      const directory = join(source, 'klein', 'records');
      await mkdir(join(directory, 'evidence'), { recursive: true });
      const save = (name: string, value: unknown) =>
        writeFile(join(directory, name), JSON.stringify(value, null, 2));
      const validate = () =>
        invoke('klein.validate', { workflowDirectory: 'klein/records', reuseProposal: true });

      const unverified = JSON.parse(JSON.stringify(workflow)) as {
        nodes: Record<string, unknown>[];
      };
      delete unverified.nodes[0]!.verify;
      await save('workflow.json', unverified);
      await save('catalog.json', catalog);
      await save('evidence/evidence.json', evidence);
      expect(await validate()).toMatchObject({
        status: 'invalid',
        errors: expect.arrayContaining([
          expect.objectContaining({ stage: 'graph', code: 'VERIFICATION_REQUIRED' })
        ])
      });

      const badReference = structuredClone(workflow);
      badReference.nodes[0]!.verify.arguments.id.from = 'step_output';
      await save('workflow.json', badReference);
      expect(await validate()).toMatchObject({
        status: 'invalid',
        errors: [
          {
            stage: 'graph',
            code: 'UNRESOLVED_REFERENCE',
            detail: 'step_output',
            hint: expect.stringContaining('"from":"receipt"')
          }
        ]
      });
      await save('workflow.json', workflow);
      expect(await validate()).toMatchObject({ status: 'awaiting_proposal' });
      const unobserved = JSON.parse(JSON.stringify(proposal)) as typeof proposal;
      unobserved.bindings.nodes.record.submitter = '#unknown-trigger';
      unobserved.bindings.nodes.record.page.open.push('#unknown-entrance');
      await save('evidence/proposal.json', unobserved);
      expect(await validate()).toMatchObject({
        status: 'invalid',
        errors: expect.arrayContaining([
          expect.objectContaining({ stage: 'evidence', code: 'ENTRANCE_EVIDENCE_REQUIRED' })
        ]),
        missing: [
          { node: 'record', kind: 'entrance', path: '/', selector: '#unknown-entrance' },
          { node: 'record', kind: 'trigger', path: '/', selector: '#unknown-trigger' }
        ]
      });
      await save('evidence/proposal.json', proposal);
      expect(await validate()).toMatchObject({ status: 'valid', errors: [], missing: [] });

      const compile = () =>
        invoke('klein.compile', {
          workflowDirectory: 'klein/records',
          reuseProposal: true
        }) as Promise<{
          compiledPluginId: string;
          artifactDigest: string;
          proposal: unknown;
        }>;
      // A later run of the session inherits the analysis of an earlier one.
      expect(await analysisPending()).toBe(false);
      const candidate = await compile();
      expect(candidate).toMatchObject({
        tools: ['run_workflow'],
        validation: 'requires_live_acceptance',
        proposal,
        // The author rewrote the create request; the other two are the analyzer's.
        interfaces: [
          { tool: 'me', origin: 'compiled' },
          { tool: 'create', origin: 'amended' },
          { tool: 'read', origin: 'drafted' }
        ]
      });
      // The saved proposal rebuilds the same package without another model call.
      const replay = await compile();
      expect(replay.artifactDigest).toBe(candidate.artifactDigest);
      expect(replay.compiledPluginId).not.toBe(candidate.compiledPluginId);
      // The author tries the candidate on the tab first: the form is filled, nothing is saved.
      expect(
        await invoke('klein.rehearse', {
          compiledPluginId: candidate.compiledPluginId,
          input: { title: 'Rehearsed record' }
        })
      ).toMatchObject({
        status: 'rehearsed',
        steps: [{ id: 'record', status: 'ready_to_write' }],
        requests: []
      });
      expect(records).toHaveLength(1);
      expect(
        await invoke('klein.install', { compiledPluginId: candidate.compiledPluginId, resourceId })
      ).toMatchObject({ state: 'active', artifactDigest: candidate.artifactDigest });
      const { selection } = await plugin('records');
      if (!('installationId' in selection)) throw Error('Expected installed graph');
      const grant = await api(
        '/api/v1/standard-plugins/installations/' + selection.installationId + '/access',
        {
          digest: candidate.artifactDigest,
          capability: 'run_workflow',
          allowed: true,
          choices: [{}]
        }
      );
      expect(grant.allowed).toBe(true);
      const consumer = await api('/api/v1/sessions', {
        commandKey: 'consumer-session',
        title: 'Run graph'
      });
      hideRecordForm = true;
      const tab = await api('/api/v1/interactions/resources', {
        kind: 'browser',
        sessionId: consumer.sessionId,
        url
      });
      const target = '/api/v1/interactions/' + tab.resourceId;
      let consumerRunId: string | undefined;
      const run = (args: object) =>
        invokeNativePeerTool(
          {
            runtime,
            headers,
            sessionId: consumer.sessionId,
            plugins: [{ ...selection, operations: ['run_workflow'] }]
          },
          'plugin.native-' + selection.installationId,
          { operation: 'run_workflow', arguments: args },
          (id) => {
            consumerRunId = id;
          }
        ).catch((error: unknown) => {
          throw new Error('Workflow call failed for ' + JSON.stringify(args), { cause: error });
        });
      await api(target + '/resume', {});
      const graph = {
        nodes: [{ id: 'record', type: 'form', tool: 'create', depends_on: [], verify: 'read' }]
      };
      const waiting = (await run({ action: 'start', input: {} })) as { handoff: { id: string } };
      expect(waiting).toMatchObject({
        graph,
        status: 'waiting_user',
        handoff: { missing: ['title'] }
      });
      const replacement = await api('/api/v1/interactions/resources', {
        kind: 'browser',
        sessionId: consumer.sessionId,
        url
      });
      await api('/api/v1/interactions/' + replacement.resourceId + '/resume', {});
      expect(
        await run({ action: 'start', input: {}, resourceId: replacement.resourceId })
      ).toMatchObject({
        status: 'needs_review',
        previous: { status: 'waiting_user' }
      });
      expect(records).toHaveLength(1);
      await api('/api/v1/interactions/' + replacement.resourceId + '/stop', {
        reason: 'acceptance_complete'
      });
      const locateBody = {
        sessionId: consumer.sessionId,
        nodeId: 'record',
        handoffId: waiting.handoff.id
      };
      expect(await api(target + '/workflow-form', locateBody)).toEqual({ located: true });
      expect(await api(target + '/workflow-form', { ...locateBody, nodeId: 'other' })).toEqual({
        located: false
      });
      expect(records).toHaveLength(1);
      expect(await run({ action: 'resume' })).toMatchObject({ status: 'waiting_user' });
      await api(target + '/takeover', {});
      const { controllerToken } = await api(target + '/controller-token', {});
      const obs: Observation = await api(target + '/observe?modes=dom');
      const button = obs.parts
        .flatMap((part) => (part.mode === 'dom' ? part.nodes : []))
        .find((n) => n.name === 'Save example' && n.actionable)!;
      await api(target + '/action', {
        controllerToken,
        action: {
          kind: 'activate',
          target: {
            observationId: obs.observationId,
            revision: obs.revision,
            targetRef: button.ref
          }
        }
      });
      const { fence: expectedFence } = await api(target + '/state');
      const observer = vi
        .spyOn(BrowserHumanPort.prototype, 'observeFresh')
        .mockRejectedValueOnce(new Error('Document temporarily unavailable'));
      try {
        const failed = await runtime.app.inject({
          method: 'POST',
          url: target + '/resume?workflow=true',
          headers,
          payload: { expectedFence }
        });
        expect(failed.statusCode).toBe(503);
        expect(failed.json()).toMatchObject({ error: { code: 'handback_observation_failed' } });
      } finally {
        observer.mockRestore();
      }
      expect(await api(target + '/state')).toMatchObject({
        controlMode: 'agent',
        fence: expectedFence + 1
      });
      const prepared = await runtime.runtime.context.sqliteDatabase.query(
        'SELECT status, fence FROM klein_workflow_returns'
      );
      expect(prepared.rows).toEqual([{ status: 'prepared', fence: expectedFence }]);
      expect(await api(target + '/resume?workflow=true', { expectedFence })).toMatchObject({
        continuation: { installationId: selection.installationId, sessionId: consumer.sessionId }
      });
      await vi.waitFor(
        async () => {
          const rows = await runtime.runtime.context.sqliteDatabase.query(
            'SELECT status FROM klein_mcp_workflows WHERE session_id=?',
            [consumer.sessionId]
          );
          expect(rows.rows[0]?.status).toBe('completed');
          const returns = await runtime.runtime.context.sqliteDatabase.query(
            'SELECT status,receipt FROM klein_workflow_returns'
          );
          expect(returns.rows).toHaveLength(1);
          expect(returns.rows[0]?.status).toBe('settled');
          expect(JSON.parse(String(returns.rows[0]?.receipt))).toMatchObject({
            status: 'completed'
          });
        },
        { timeout: 15000 }
      );
      expect(records).toHaveLength(2);
      expect(await api(target + '/workflow-form', locateBody)).toEqual({ located: false });
      expect(await run({ action: 'resume' })).toMatchObject({
        status: 'completed',
        outputs: { record: { title: 'Human record' } }
      });
      expect(await run({ action: 'resume' })).toMatchObject({ status: 'completed' });
      expect(records).toEqual([{ title: 'Existing record' }, { title: 'Human record' }]);
      expect(await run({ action: 'start', input: { title: 'Automated record' } })).toMatchObject({
        status: 'completed',
        outputs: { record: { title: 'Automated record' } }
      });
      expect(records.map(({ title }) => title)).toEqual([
        'Existing record',
        'Human record',
        'Automated record'
      ]);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      nextIdentity = () => {
        entered.resolve();
        return release.promise;
      };
      const originalTakeover = KleinWorkflowHost.prototype.requestTakeover;
      const spy = vi
        .spyOn(KleinWorkflowHost.prototype, 'requestTakeover')
        .mockImplementationOnce(function (this: KleinWorkflowHost, ...args) {
          const result = originalTakeover.call(this, ...args);
          release.resolve();
          return result;
        });
      try {
        const active = run({ action: 'start', input: { title: 'Reviewed record' } });
        await Promise.race([entered.promise, active]);
        const { items } = await api(
          '/api/v1/sessions/' + consumer.sessionId + '/items?conversation=1'
        );
        const running = items.find(
          (item: { payload: { runId?: string; tool?: string; status?: string } }) =>
            item.payload.runId === consumerRunId &&
            item.payload.tool === 'plugin.native-' + selection.installationId &&
            item.payload.status === 'running'
        );
        expect(running).toBeDefined();
        const progressUrl =
          '/api/v1/runs/' +
          running.payload.runId +
          '/calls/' +
          encodeURIComponent(running.payload.callId) +
          '/progress';
        const progress = await runtime.app.inject({ url: progressUrl, headers });
        expect(progress.statusCode).toBe(200);
        expect(progress.headers['cache-control']).toBe('private, no-store');
        expect(progress.json()).toEqual({
          progress: {
            state: 'RUNNING',
            steps: {},
            graph,
            lastEvent: { type: 'mcp.read' }
          }
        });
        const otherCall = '/api/v1/runs/' + running.payload.runId + '/calls/other/progress';
        expect((await runtime.app.inject({ url: otherCall, headers })).statusCode).toBe(404);
        expect(
          (await runtime.app.inject({ url: progressUrl, headers: { host: headers.host } }))
            .statusCode
        ).toBeGreaterThanOrEqual(400);
        const [state] = await Promise.all([active, api(target + '/takeover', {})]);
        expect(state).toMatchObject({
          graph,
          status: 'waiting_user',
          handoff: { reason: 'requested' }
        });
        expect((await runtime.app.inject({ url: progressUrl, headers })).statusCode).toBe(200);
        expect(records).toHaveLength(3);
        await api(target + '/resume', {});
        expect(await run({ action: 'resume' })).toMatchObject({
          status: 'completed',
          outputs: { record: { title: 'Reviewed record' } }
        });
        expect(records).toHaveLength(4);
      } finally {
        release.resolve();
        spy.mockRestore();
      }
    } finally {
      await host?.close();
      await new Promise<void>((done) => site.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
  300000
);

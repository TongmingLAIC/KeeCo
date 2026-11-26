import type { Observation } from '@keeco/interaction-contracts';
import type { SessionPluginSelection } from '@keeco/contracts';
import { configSchema } from '@keeco/config';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { KleinWorkflowHost } from '@keeco/plugins/klein/host/workflow';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';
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
    const html = `<title>Records</title><form id="record"><label>Title<input name="title"></label><button>Save</button></form>
    <button onclick="document.querySelector('input').value='Human record'; document.querySelector('form').requestSubmit()">Save example</button>
    <script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();await fetch('/records',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:e.target.elements.namedItem('title').value})});};</script>`;
    const site = createServer(async (req, res) => {
      if (req.url === '/') {
        res.setHeader('content-type', 'text/html');
        res.end(html);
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
      await writeFile(
        join(source, 'api.ts'),
        "export const me = () => fetch('/me').then(r => r.json());"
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
      expect((await api('/api/v1/ui-plugins')).bindings).toContainEqual(
        expect.objectContaining({ pluginKey: 'keeco.klein', active: true })
      );
      const { selection: author } = await plugin('klein');
      const { installationId } = await hostPluginBinding(runtime, 'klein');
      let sessionId: string | undefined;
      const invoke = (name: string, args: object) =>
        invokeNativePeerTool(
          {
            runtime,
            headers,
            ...(sessionId ? { sessionId } : { projectId: project.id }),
            installationId,
            plugins: [{ ...author, operations: [name] }]
          },
          name,
          args,
          (_runId, id) => {
            sessionId = id;
          }
        );

      const extracted = (await invoke('klein.inspect', { discover: true })) as {
        tools: { name: string; runtime: unknown }[];
      };
      expect(extracted).toMatchObject({
        coverage: expect.any(Object),
        interfaces: expect.arrayContaining([
          expect.objectContaining({ method: 'GET', path: '/me', status: 'callable' })
        ])
      });
      // The compiler's tool reaches the author with the entry the runtime accepts.
      expect(extracted.tools[0]!.runtime).toEqual({
        entry: { name: extracted.tools[0]!.name, request: { method: 'GET', path: '/me' } },
        reads: true,
        blocking: [],
        compatible: true
      });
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
        reads: [
          { tool: 'me', request: { method: 'GET', path: '/me' } },
          { tool: 'read', request: { method: 'GET', path: '/records/{id}' }, arguments: { id: 0 } }
        ]
      })) as { page: unknown; network: unknown[] };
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
              page: { path: '/' },
              driver: 'native-form',
              form: '#record',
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
      const validate = () => invoke('klein.validate', { workflowDirectory: 'klein/records' });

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

      await save('workflow.json', workflow);
      expect(await validate()).toMatchObject({ status: 'awaiting_proposal' });
      const unobserved = JSON.parse(JSON.stringify(proposal)) as typeof proposal;
      unobserved.bindings.nodes.record.fields.title.selector = 'input[name="missing"]';
      await save('evidence/proposal.json', unobserved);
      expect(await validate()).toMatchObject({
        status: 'invalid',
        errors: expect.arrayContaining([
          expect.objectContaining({ stage: 'evidence', code: 'FIELD_EVIDENCE_MISSING' })
        ])
      });
      await save('evidence/proposal.json', proposal);
      expect(await validate()).toMatchObject({ status: 'valid', errors: [], missing: [] });

      const compile = () =>
        invoke('klein.compile', { workflowDirectory: 'klein/records' }) as Promise<{
          compiledPluginId: string;
          artifactDigest: string;
          proposal: unknown;
        }>;
      const candidate = await compile();
      expect(candidate).toMatchObject({
        tools: ['run_workflow'],
        validation: 'requires_live_acceptance',
        proposal
      });
      // The saved proposal rebuilds the same package without another model call.
      const replay = await compile();
      expect(replay.artifactDigest).toBe(candidate.artifactDigest);
      expect(replay.compiledPluginId).not.toBe(candidate.compiledPluginId);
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
      expect(await run({ action: 'start', input: {} })).toMatchObject({
        graph,
        status: 'waiting_user',
        handoff: { missing: ['title'] }
      });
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
      expect(await api(target + '/resume?workflow=true', {})).toMatchObject({
        continuation: { installationId: selection.installationId, sessionId: consumer.sessionId }
      });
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
        expect((await runtime.app.inject({ url: progressUrl, headers })).statusCode).toBe(404);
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

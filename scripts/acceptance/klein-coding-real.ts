/** Lets the selected real model author, validate, compile and install a Klein workflow from the
 * project files and the open website, then run it in the session tab. Only the user's requests
 * are submitted; the website's records are checked independently afterwards. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import type { Observation } from '@keeco/interaction-contracts';
import type { SessionPluginSelection } from '@keeco/contracts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { allocateLoopbackPort } from '../../apps/desktop/src/config-bootstrap.js';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { openConnectedCodingModel } from './connected-coding-model.js';

const workflowRoot = process.env.KLEIN_WORKFLOW_ROOT;
assert(workflowRoot, 'pass KLEIN_WORKFLOW_ROOT pointing at the clean Klein upstream checkout');
const connected = process.env.ACCEPTANCE_CONNECTED_DATA_ROOT;
assert(connected, 'pass ACCEPTANCE_CONNECTED_DATA_ROOT');
const output = resolve(process.argv[2] ?? '.local/klein-coding');
await mkdir(output, { recursive: true, mode: 0o700 });
const evidence = await mkdtemp(join(output, 'author-'));
const provider = await openConnectedCodingModel(connected, process.env.ACCEPTANCE_MODEL_ID, {
  ...(process.env.ACCEPTANCE_CONTROL_ROOT
    ? { controlRoot: process.env.ACCEPTANCE_CONTROL_ROOT }
    : {}),
  requireContextLength: false
});
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-klein-coding-')));
// The project directory name becomes the generated package key.
const repository = join(root, 'records');
const requests = {
  create:
    '为这个网站做一个 KeeCo 插件：创建一条记录，缺少标题时让我在原网页填写，保存后核对记录。网站源码就是当前工作目录，接口源码在 api/，网站已经在会话的标签里打开。可用站内现有的第 0 号示例记录做只读取证，禁止提交测试数据。用 Klein 生成草稿，把任务图、接口目录、证据和页面绑定保存到项目内的 klein/ 目录，以便重放。做好并安装。',
  start: '运行刚做好的插件，不传标题。',
  resume: '我已经在网页里填写并保存，标签也交还了，请继续核对。'
};
const report = {
  model: provider.model.name,
  sessionId: '',
  runs: [] as { runId: string; request: string }[],
  tools: {} as Record<string, string[]>,
  confirmations: [] as string[],
  workflowDirectory: '',
  passed: false,
  verified: [] as string[],
  calls: provider.calls,
  failure: ''
};

// The same site as tests/klein-installation.test.ts, with an independent write counter.
const html = `<title>Records</title><a href="/records/0">Existing record #0</a><form id="record"><label>Title<input name="title"></label><button>Save</button></form>
<button onclick="document.querySelector('input').value='Human record'; document.querySelector('form').requestSubmit()">Save example</button>
<script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();await fetch('/records',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:e.target.elements.namedItem('title').value})});};</script>`;
const records = [{ title: 'Existing record' }];
let writes = 0;
const site = createServer(async (req, res) => {
  if (req.url === '/') {
    res.setHeader('content-type', 'text/html');
    res.end(html);
    return;
  }
  res.setHeader('content-type', 'application/json');
  if (req.url === '/me') {
    res.end(JSON.stringify({ id: 1 }));
    return;
  }
  if (req.url === '/records' && req.method === 'POST') {
    writes++;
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
type Host = Awaited<ReturnType<typeof startPersonalLocal>>;
let host: Host | undefined;
// Assigned once the host is up; both stay usable while the host closes down.
let api: <T>(url: string, payload?: object, expected?: number) => Promise<T> = async () => {
  throw new Error('host is not running');
};
let activeRun = '';
try {
  await mkdir(repository);
  await writeFile(join(repository, 'index.html'), html);
  await mkdir(join(repository, 'api'));
  await writeFile(
    join(repository, 'api/requests.ts'),
    [
      "import { client } from 'site-sdk';",
      "export const me = () => fetch('/me').then(r => r.json());",
      'export const get = (id: number) => client.get(`/records/${id}`);',
      'export const create = (data: { title: string }) => client.post("/records", data);'
    ].join('\n')
  );
  await new Promise<void>((done) => site.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + (site.address() as { port: number }).port + '/';

  const key = randomBytes(32);
  const port = await allocateLoopbackPort();
  const origin = 'http://127.0.0.1:' + port;
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      identity: { mode: 'local-default', localOrigin: origin, cookieName: 'klein_coding' },
      browserUse: {
        launchRoot: join(root, 'browser'),
        headless: true,
        devServices: [
          { host: '127.0.0.1', port: Number(new URL(url).port), label: 'Isolated Klein website' }
        ]
      },
      logging: { level: 'error' }
    }),
    {
      userTerminalHome: join(root, 'home'),
      admissionRuns: true,
      hostKey: {
        id: 'klein-coding',
        state: async () => 'available',
        current: async () => ({ keyId: 'klein-coding', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => repository
      },
      kleinToolchain: { workflowRoot }
    }
  );
  const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'klein-coding' });
  api = async <T>(url: string, payload?: object, expected = 200): Promise<T> => {
    const res = await host!.app.inject({
      url,
      method: payload ? 'POST' : 'GET',
      headers: { host: new URL(origin).host, origin, cookie: 'klein_coding=' + boot.token },
      ...(payload ? { payload } : {})
    });
    assert.equal(
      res.statusCode,
      expected,
      url +
        ' ' +
        (res.statusCode === expected ? '' : (res.json()?.error?.message ?? res.json()?.error?.code))
    );
    return res.json();
  };

  const providerRow = await api<{ data: { id: string } }>(
    '/api/v1/model-providers?scope=own',
    {
      providerKey: 'klein',
      name: 'Klein coding',
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey
    },
    201
  );
  const model = await api<{ data: { id: string } }>(
    '/api/v1/models?scope=own',
    {
      providerId: providerRow.data.id,
      modelId: 'klein-coding',
      upstreamModelId: 'klein-coding',
      name: provider.model.name,
      protocol: 'openai.chat'
    },
    201
  );
  await api('/api/v1/models/update?scope=own&id=' + model.data.id, {
    contextLength: provider.model.contextLength,
    maxOutputTokens: 4096,
    protocolCapabilities: {
      'openai.chat': {
        parameterProfile: {
          revision: 'klein-coding',
          controls: [],
          assistantReasoning:
            provider.model.reasoningReplayProtocol === 'assistant-reasoning-v1' ? 'replay' : 'omit'
        }
      }
    }
  });
  await api('/api/self/v1/models/default', { defaultModelId: model.data.id });

  // Klein loads sources from the session's project. A standalone coding-folder
  // binding does not grant the project access required by the compiler.
  const chosen = await api<{ selection: { token: string } }>(
    '/api/v1/projects/local-folder/choose',
    {}
  );
  const { project } = await api<{ project: { id: string } }>(
    '/api/v1/projects/local-folder/create',
    {
      name: 'Records',
      selectionToken: chosen.selection.token,
      commandKey: 'klein-fixture-project'
    }
  );
  const { sessionId } = await api<{ sessionId: string }>(
    '/api/v1/sessions',
    {
      commandKey: 'klein-fixture-session',
      title: 'Records workflow',
      projectId: project.id
    },
    201
  );
  report.sessionId = sessionId;

  const session = () => api<{ session: { mainRunId?: string } }>('/api/v1/sessions/' + sessionId);
  const plugin = async (packageKey: string) =>
    (
      await api<{ items: { packageKey: string; selection: SessionPluginSelection }[] }>(
        '/api/v1/session-plugins'
      )
    ).items.find((item) => item.packageKey === packageKey)?.selection;
  const owner = (await host.owners.current())!;
  await host.pluginPlatform!.prepareLocalBundle?.(
    { tenantId: owner.tenantId, subjectId: owner.userId, subjectKind: 'user' },
    '@keeco/plugins/klein'
  );
  const klein = await plugin('klein');
  assert(klein, 'Klein is not offered to this session');
  const tab = await api<{ resourceId: string }>(
    '/api/v1/interactions/resources',
    {
      kind: 'browser',
      sessionId,
      url
    },
    201
  );
  const route = '/api/v1/interactions/' + tab.resourceId;
  await api(route + '/resume', {});

  // Only this fixture and these capabilities exist in the isolated host.
  const allowed = /^(klein\.|workspace\.files\.|plugin\.native-|tools\.load|session\.resource\.)/;
  async function turn(request: string, plugins: SessionPluginSelection[]) {
    const previous = (await session()).session.mainRunId;
    const draft = await api<{ submissionToken: string }>('/api/v1/session-drafts', {}, 201);
    await api(
      '/api/v1/session-inputs',
      {
        sessionId,
        submissionToken: draft.submissionToken,
        kind: 'advance',
        text: request,
        modelId: model.data.id,
        executionOptions: { taskMode: 'execute', approvalMode: 'on_demand' },
        plugins
      },
      202
    );
    activeRun = '';
    let status = '';
    const until = Date.now() + 20 * 60_000;
    while (Date.now() < until) {
      // The session still names the previous run until the new one is admitted.
      if (!activeRun || activeRun === previous)
        activeRun = (await session()).session.mainRunId ?? '';
      if (activeRun && activeRun !== previous) {
        status = (await host!.runs!.store.getRun(activeRun))?.status ?? 'pending';
        if (!['pending', 'running', 'canceling'].includes(status)) break;
        const { approvals } = await api<{
          approvals: {
            actionable: boolean;
            status: string;
            capabilityId: string;
            callId: string;
            requestDigest: string;
          }[];
        }>('/api/v1/runs/' + activeRun + '/approvals');
        for (const approval of approvals.filter(
          (item) => item.status === 'pending' && item.actionable
        )) {
          assert(
            allowed.test(approval.capabilityId),
            'unexpected approval ' + approval.capabilityId
          );
          report.confirmations.push(approval.capabilityId);
          await api(
            '/api/v1/genui/runs/' +
              activeRun +
              '/permissions/' +
              encodeURIComponent(approval.callId),
            { decision: 'approved', requestDigest: approval.requestDigest }
          );
        }
      }
      await delay(750);
    }
    assert.equal(status, 'succeeded', 'run ' + activeRun + ' ended as ' + status);
    const runId = activeRun;
    report.runs.push({ runId, request });
    report.tools[runId] = (
      await host!.runtime.context.sqliteDatabase.query(
        "SELECT provider_or_tool FROM agent_call_correlations WHERE run_id=? AND kind='tool' AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'",
        [runId]
      )
    ).rows.map((row) => String(row.provider_or_tool));
    return runId;
  }

  // turn() records the receipts under the run it returns.
  const authored = report.tools[await turn(requests.create, [klein])]!;
  for (const operation of ['klein.draft', 'klein.validate', 'klein.compile', 'klein.install'])
    assert(authored.includes(operation), 'the model did not use ' + operation);
  assert(
    authored.includes('workspace.files.write') || authored.includes('workspace.files.edit'),
    'the model did not write the task with project files'
  );
  const drafts = await readdir(join(repository, 'klein')).catch(() => []);
  for (const directory of ['.', ...drafts])
    if (existsSync(join(repository, 'klein', directory, 'workflow.json')))
      report.workflowDirectory = directory;
  assert(report.workflowDirectory, 'no workflow directory was written under klein/');
  for (const name of [
    'workflow.json',
    'catalog.json',
    'evidence/evidence.json',
    'evidence/proposal.json'
  ])
    assert(
      existsSync(join(repository, 'klein', report.workflowDirectory, name)),
      'missing ' + name
    );
  const generated = await plugin('records');
  assert(generated && 'installationId' in generated, 'the compiled plugin was not installed');
  assert.deepEqual(generated.operations, ['run_workflow']);
  const installation = '/api/v1/standard-plugins/installations/' + generated.installationId;
  const { revision } = await api<{ revision: { digest: string } }>(installation);
  const grant = await api<{ allowed: boolean }>(installation + '/access', {
    digest: revision.digest,
    capability: 'run_workflow',
    choices: [{}],
    allowed: true
  });
  assert(grant.allowed, 'the isolated site workflow needs permission to run');
  report.verified.push(
    'model generated a Klein draft, saved it, validated, compiled and installed'
  );

  await turn(requests.start, [generated]);
  // The person takes the tab, fills the form with the page's own button and hands it back.
  assert.equal(writes, 0, 'the workflow wrote before the person saved');
  await api(route + '/takeover', {});
  const { controllerToken } = await api<{ controllerToken: string }>(
    route + '/controller-token',
    {}
  );
  const observed: Observation = await api(route + '/observe?modes=dom');
  const button = observed.parts
    .flatMap((part) => (part.mode === 'dom' ? part.nodes : []))
    .find((node) => node.name === 'Save example' && node.actionable);
  assert(button, 'the save button is not reachable for the person');
  await api(route + '/action', {
    controllerToken,
    action: {
      kind: 'activate',
      target: {
        observationId: observed.observationId,
        revision: observed.revision,
        targetRef: button.ref
      }
    }
  });
  const { fence } = await api<{ fence: number }>(route + '/state');
  const { continuation } = await api<{
    continuation?: { installationId: string; sessionId: string };
  }>(route + '/resume?workflow=true', { expectedFence: fence });
  assert.equal(continuation?.installationId, generated.installationId);
  assert.equal(continuation?.sessionId, sessionId);
  report.verified.push('no write before the person saved');

  await turn(requests.resume, [generated]);
  assert.deepEqual(records, [{ title: 'Existing record' }, { title: 'Human record' }]);
  assert.equal(writes, 1, 'the submission was repeated');
  report.verified.push('resume verified the saved record without a second write');
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  if (activeRun && host?.runs)
    await api('/api/v1/runs/' + activeRun + '/cancel', {}).catch(() => {});
  if (report.sessionId)
    await writeFile(
      join(evidence, 'session.json'),
      JSON.stringify(
        await api('/api/v1/sessions/' + report.sessionId + '/items?limit=200'),
        null,
        2
      ),
      { mode: 0o600 }
    ).catch(() => {});
  await host?.close();
  await provider.close();
  await new Promise<void>((done) => site.close(() => done()));
  await cp(repository, join(evidence, 'files'), { recursive: true }).catch(() => {});
  await rm(root, { recursive: true, force: true });
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(report.passed, report.failure, report.verified, join(evidence, 'report.json'));
}

/** Real configured model → shipped 灵玑•织语 → website evidence, page models, a generated skill and its
 * first run. The model is never simulated. Fixture mode drives an isolated local website end to end with
 * the prompts the archived acceptance used; site mode opens a visible browser for a person to sign in to a
 * real website and do the work once, then asks for the same work in ordinary words.
 *
 *   node --import tsx scripts/acceptance/appweave-coding-real.ts [output] [--site <url>]
 *     [--skill <要开发的技能>] [--input <json>] [--capture-ms <n>] [--turn-minutes <n>]
 *     [--model-config <private-model.json>]
 *
 * The model is the enterprise account of ACCEPTANCE_CONNECTED_DATA_ROOT, or the real provider named
 * by an owner-only config file (baseUrl, apiKey, modelId, contextLength, maxOutputTokens).
 *
 * The host, SQLite, attachments, cookies and browser profile are isolated and removed afterwards. Only
 * the user's requests and the website's own traffic reach the model. Evidence stays under the output
 * directory (`.local/` by default); the connected data root is read for the model connection only.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from 'playwright';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { releasePluginDeclaration, type SessionPluginSelection } from '@keeco/contracts';
import type { StandardRevision } from '@keeco/plugin-platform';
import { configSchema } from '@keeco/config';
import { allocateLoopbackPort } from '../../apps/desktop/src/config-bootstrap.js';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { hostPluginBinding } from '../../tests/helpers/host-plugin.js';
import { openConnectedCodingModel, type CodingModelCall } from './connected-coding-model.js';

interface Options {
  output: string;
  site: URL | null;
  skill: string;
  input: string;
  captureMs: number;
  turnMinutes: number;
  modelConfig: string | null;
}

function options(argv: string[]): Options {
  const parsed: Options = {
    output: '.local/appweave-coding',
    site: null,
    skill: '查询条目',
    input: '{}',
    captureMs: 0,
    turnMinutes: 20,
    modelConfig: null
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    const next = (): string => {
      const value = argv[index + 1];
      assert(value && !value.startsWith('--'), `${flag} needs a value`);
      index += 1;
      return value;
    };
    if (flag === '--site') parsed.site = new URL(next());
    else if (flag === '--skill') parsed.skill = next();
    else if (flag === '--input') parsed.input = next();
    else if (flag === '--capture-ms') parsed.captureMs = Number(next());
    else if (flag === '--turn-minutes') parsed.turnMinutes = Number(next());
    else if (flag === '--model-config') parsed.modelConfig = next();
    else if (!flag.startsWith('--') && index === 0) parsed.output = flag;
    else throw new Error('Unknown argument ' + flag);
  }
  const { site } = parsed;
  if (site) assert(['http:', 'https:'].includes(site.protocol), '--site must be an http(s) URL');
  // A person signs in and works once; the fixture only needs one polling cycle.
  parsed.captureMs ||= site ? 120000 : 1500;
  return parsed;
}

/** Where the real model comes from. Neither source ever simulates a response. */
interface ModelSource {
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly contextLength: number | null;
  readonly maxOutputTokens: number;
  readonly replayReasoning: boolean;
  readonly calls: CodingModelCall[];
  readonly close: () => Promise<void>;
}

/** An owner-only file naming a real provider: baseUrl, apiKey, modelId, contextLength, maxOutputTokens. */
async function privateModel(file: string): Promise<ModelSource> {
  const handle = await open(resolve(file), 'r');
  try {
    assert.equal(
      (await handle.stat()).mode & 0o077,
      0,
      'the model config must be private to its owner'
    );
    const parsed = JSON.parse(await handle.readFile('utf8')) as Record<string, unknown>;
    const url = new URL(String(parsed.baseUrl));
    assert(
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) &&
        !url.username &&
        !url.password,
      'baseUrl must be an https endpoint or a loopback inference service'
    );
    const contextLength = Number(parsed.contextLength);
    const maxOutputTokens = Number(parsed.maxOutputTokens);
    assert(
      parsed.apiKey && parsed.modelId && contextLength > 0 && maxOutputTokens > 0,
      'the model config needs apiKey, modelId, contextLength and maxOutputTokens'
    );
    return {
      name: String(parsed.modelId),
      baseUrl: url.href,
      apiKey: String(parsed.apiKey),
      contextLength,
      maxOutputTokens,
      replayReasoning: false,
      calls: [],
      close: async () => {}
    };
  } finally {
    await handle.close();
  }
}

const settings = options(process.argv.slice(2));
const source = settings.modelConfig
  ? await privateModel(settings.modelConfig)
  : await (async (): Promise<ModelSource> => {
      const connected = process.env.ACCEPTANCE_CONNECTED_DATA_ROOT;
      assert(connected, 'pass ACCEPTANCE_CONNECTED_DATA_ROOT or --model-config <file>');
      const provider = await openConnectedCodingModel(connected, process.env.ACCEPTANCE_MODEL_ID, {
        maxOutputTokens: 8192,
        requireContextLength: false,
        ...(process.env.ACCEPTANCE_CONTROL_ROOT
          ? { controlRoot: resolve(process.env.ACCEPTANCE_CONTROL_ROOT) }
          : {})
      });
      return {
        name: provider.model.name,
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey,
        contextLength: provider.model.contextLength ?? null,
        // The relay caps one answer at 8192 tokens.
        maxOutputTokens: 8192,
        replayReasoning: provider.model.reasoningReplayProtocol === 'assistant-reasoning-v1',
        calls: provider.calls,
        close: () => provider.close()
      };
    })();
const output = resolve(settings.output);
await mkdir(output, { recursive: true, mode: 0o700 });
const evidence = await mkdtemp(join(output, settings.site ? 'site-' : 'fixture-'));
const root = await mkdtemp(join(tmpdir(), 'keeco-appweave-real-'));
const report = {
  mode: settings.site ? 'site' : 'fixture',
  model: source.name,
  source: settings.modelConfig ? 'model-config' : 'connected',
  site: '' as string,
  sessionId: '',
  resourceId: '',
  turns: [] as { name: string; status: string; runId: string | null; seconds: number }[],
  approvals: [] as string[],
  refusedApprovals: [] as string[],
  tasks: [] as unknown[],
  context: null as null | { id: string; entities: unknown[]; operations: unknown[] },
  skill: null as null | { packageKey: string; files: string[]; coverage: unknown },
  execution: null as null | {
    started: number;
    completed: number;
    results: { status: string; operation?: string; result?: unknown }[];
  },
  verified: [] as string[],
  failures: [] as string[],
  passed: false,
  calls: source.calls
};

const failure = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

/** A person presses Enter after signing in or finishing the work in the visible browser. */
function waitForEnter(message: string): Promise<void> {
  return new Promise((settle) => {
    const lines = createInterface({ input: process.stdin });
    process.stdout.write(message + '\n');
    lines.once('line', () => {
      lines.close();
      settle();
    });
  });
}

/** Copies a tree for review, skipping anything that would exceed the budget. */
async function copyTree(source: string, target: string, budget = 8 * 1024 * 1024) {
  const files: string[] = [];
  let used = 0;
  const visit = async (from: string, to: string): Promise<void> => {
    await mkdir(to, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(from, { withFileTypes: true })) {
      const next = join(from, entry.name);
      const destination = join(to, entry.name);
      if (entry.isDirectory()) {
        await visit(next, destination);
        continue;
      }
      if (!entry.isFile()) continue;
      const size = (await stat(next)).size;
      if (used + size > budget) continue;
      used += size;
      await cp(next, destination);
      files.push(destination.slice(evidence.length + 1));
    }
  };
  await visit(source, target).catch(() => undefined);
  return files;
}

let itemName = '织语验收条目';
const requests: string[] = [];
const website = settings.site
  ? null
  : createServer((req, res) => {
      if (req.url === '/api/items') {
        requests.push(req.headers.cookie ?? '');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ items: [{ id: 'fixture-item-001', name: itemName }] }));
        return;
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(
        '<!doctype html><title>织语验收系统</title><h1>条目列表</h1><button id="load">查询条目</button><pre id="items"></pre><script>const load=()=>fetch("/api/items").then(r=>r.json()).then(x=>document.querySelector("#items").textContent=JSON.stringify(x));document.querySelector("#load").onclick=load;setInterval(load,400);</script>'
      );
    });
if (website) await new Promise<void>((settle) => website.listen(0, '127.0.0.1', settle));
const sitePort = website ? (website.address() as { port: number }).port : 0;
const site = settings.site ? settings.site.origin : 'http://127.0.0.1:' + sitePort;
report.site = site;

type Host = Awaited<ReturnType<typeof startPersonalLocal>>;
let host: Host | undefined;
let api: <T>(url: string, payload?: object, expected?: number) => Promise<T> = async () => {
  throw new Error('host is not running');
};
try {
  const key = randomBytes(32);
  const port = await allocateLoopbackPort();
  const origin = 'http://127.0.0.1:' + port;
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      browserUse: {
        launchRoot: join(root, 'browser'),
        // A person signs in to a real website in the window KeeCo itself opens.
        headless: !settings.site,
        ...(sitePort
          ? {
              devServices: [
                { host: '127.0.0.1', port: sitePort, label: 'Isolated AppWeave website' }
              ]
            }
          : {})
      },
      identity: { mode: 'local-default', localOrigin: origin, cookieName: 'appweave_coding' },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'appweave-coding',
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'appweave-coding', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'appweave-coding' });
  api = async <T>(url: string, payload?: object, expected = 200): Promise<T> => {
    const response = await host!.app.inject({
      url,
      method: payload ? 'POST' : 'GET',
      headers: { host: new URL(origin).host, origin, cookie: 'appweave_coding=' + boot.token },
      ...(payload ? { payload } : {})
    });
    assert.equal(response.statusCode, expected, `${url}: ${response.body}`);
    return response.json();
  };

  // The isolated host reaches the model only through this registration.
  const supplied = await api<{ data: { id: string } }>(
    '/api/v1/model-providers?scope=own',
    {
      providerKey: 'appweave-coding',
      name: 'AppWeave real acceptance',
      baseUrl: source.baseUrl,
      apiKey: source.apiKey
    },
    201
  );
  const model = await api<{ data: { id: string } }>(
    '/api/v1/models?scope=own',
    {
      providerId: supplied.data.id,
      modelId: 'appweave-coding',
      upstreamModelId: settings.modelConfig ? source.name : 'appweave-coding',
      name: source.name,
      protocol: 'openai.chat'
    },
    201
  );
  await api(`/api/v1/models/update?scope=own&id=${model.data.id}`, {
    contextLength: source.contextLength,
    maxOutputTokens: source.maxOutputTokens,
    protocolCapabilities: {
      'openai.chat': {
        parameterProfile: {
          revision: 'appweave-coding-v1',
          controls: [],
          assistantReasoning: source.replayReasoning ? 'replay' : 'omit'
        }
      }
    }
  });
  await api('/api/self/v1/models/default', { defaultModelId: model.data.id });

  const owner = (await host.owners.current())!;
  const weave = await hostPluginBinding(host, 'appweave');
  const selected = async (prefix: string) => {
    const { items } = await api<{
      items: { packageKey: string; selection?: SessionPluginSelection }[];
    }>('/api/v1/session-plugins');
    const row = items.find(
      (entry) => entry.packageKey === prefix || entry.packageKey.startsWith(prefix)
    );
    assert(
      row?.selection && row.selection.operations.length,
      'Expected an installed plugin ' + prefix
    );
    return { packageKey: row.packageKey, selection: row.selection };
  };
  const plugin = (await selected('appweave')).selection;
  assert(plugin.operations.includes('appweave.capture'), 'selectable AppWeave Bundle');

  let sessionId: string | undefined;
  let lastRunId: string | null = null;
  const turn = async (name: string, text: string, selection: SessionPluginSelection = plugin) => {
    // Only the selected plugin's own calls are ever approved; anything else is refused.
    const allowed = new Set(
      'installationId' in selection
        ? ['plugin.native-' + selection.installationId]
        : selection.operations
    );
    const approved = new Set<string>();
    const started = Date.now();
    const draft = await api<{ submissionToken: string }>('/api/v1/session-drafts', {}, 201);
    const accepted = await api<{ sessionId: string }>(
      '/api/v1/session-inputs',
      {
        submissionToken: draft.submissionToken,
        ...(sessionId ? { sessionId } : {}),
        kind: 'advance',
        modelId: model.data.id,
        text,
        plugins: [selection],
        executionOptions: { taskMode: 'execute', approvalMode: 'on_demand' }
      },
      202
    );
    sessionId = accepted.sessionId;
    report.sessionId = sessionId;
    // Skill delivery is many real model turns: schemas, source files, coverage and installation.
    const until = Date.now() + settings.turnMinutes * 60_000;
    let status = 'pending';
    let runId: string | null = null;
    while (Date.now() < until) {
      const detail = await api<{ session: { mainRunId: string | null } }>(
        `/api/v1/sessions/${sessionId}`
      );
      runId = detail.session.mainRunId;
      status = runId ? ((await host!.runs!.store.getRun(runId))?.status ?? 'pending') : 'pending';
      if (runId && runId !== lastRunId) {
        const pending = await api<{
          approvals: {
            actionable: boolean;
            callId: string;
            capabilityId: string;
            requestDigest: string;
          }[];
        }>(`/api/v1/runs/${runId}/approvals`);
        for (const row of pending.approvals.filter(
          (item) => item.actionable && !approved.has(item.callId)
        )) {
          const decision = allowed.has(row.capabilityId) ? 'approved' : 'rejected';
          if (decision === 'rejected') report.refusedApprovals.push(row.capabilityId);
          else report.approvals.push(row.capabilityId);
          await api(`/api/v1/runs/${runId}/approvals/${encodeURIComponent(row.callId)}`, {
            decision,
            requestDigest: row.requestDigest
          });
          approved.add(row.callId);
        }
        if (!['pending', 'running', 'canceling'].includes(status)) break;
      }
      await delay(1000);
    }
    const items = await api(`/api/v1/sessions/${sessionId}/items?limit=200`);
    await writeFile(
      join(evidence, `turn-${name}.json`),
      JSON.stringify({ request: text, status, runId, items }, null, 2),
      { mode: 0o600 }
    );
    report.turns.push({ name, status, runId, seconds: Math.round((Date.now() - started) / 1000) });
    console.log('APPWEAVE', name, status, runId, report.turns.at(-1)!.seconds + 's');
    return status;
  };
  const expectTurn = async (name: string, text: string, selection?: SessionPluginSelection) => {
    const status = await turn(name, text, selection ?? plugin);
    lastRunId = report.turns.at(-1)!.runId;
    if (status !== 'succeeded') report.failures.push(`turn ${name} ended ${status}`);
    return status;
  };
  const taskRoot = join(root, 'data/application-engine-evidence', weave.installationId);
  const openTasks = () => new DatabaseSync(join(taskRoot, 'appweave.sqlite'), { readOnly: true });
  const skillTaskId = async () => {
    const db = openTasks();
    try {
      const row = db
        .prepare(
          "SELECT id FROM tasks WHERE kind='skills' AND state='done' ORDER BY created_at DESC"
        )
        .get() as { id: string } | undefined;
      assert(row, 'the model must complete a native skill task');
      return row.id;
    } finally {
      db.close();
    }
  };

  let skillTask = '';
  let installedPackage: { packageKey: string; selection: SessionPluginSelection } | undefined;
  let before = 0;
  let resource: { resourceId: string } | undefined;
  const browser = host.runtime.context.browserUse.plugin;
  try {
    await expectTurn('setup', '用织语检查任务。');
    resource = await api<{ resourceId: string }>(
      '/api/v1/interactions/resources',
      { kind: 'browser', url: site + '/', sessionId },
      201
    );
    report.resourceId = resource.resourceId;
    if (!settings.site) {
      // The fixture stands in for a signed-in session with one cookie; no real credential is used.
      const admission = await browser.service.applicationResourceAdmission({
        subjectId: owner.ownerId,
        resourceId: resource.resourceId,
        readOnly: true
      });
      await browser.provider.borrowApplicationPage(
        admission.binding,
        admission.assertCurrent,
        async (leased) => {
          const page = leased as Page;
          await page.context().addCookies([{ name: 'weave_fixture', value: 'owned', url: site }]);
          await page.goto(site);
        }
      );
    } else {
      await waitForEnter(
        '请在 KeeCo 打开的浏览器窗口里登录 ' +
          site +
          '，停留在要操作的页面上，然后回到这里按回车开始录制。'
      );
      console.log(
        '开始录制，请在 ' + Math.round(settings.captureMs / 1000) + ' 秒内完成一遍要建模的操作。'
      );
    }
    const resourceId = resource.resourceId;
    if (settings.site) {
      await expectTurn(
        'record',
        `用织语录制我在网页上做的操作：resourceId=${resourceId}，mode=record，durationMs=${settings.captureMs}。录制结束后告诉我这次录制的结果。`
      );
      await expectTurn(
        'model',
        '根据刚才的录制完成业务建模：用这次录制准备语境任务，阅读任务书和页面材料后提交各页结果并收卷。完成后告诉我识别出的实体和操作，哪些有证据支持。'
      );
      await expectTurn(
        'skill',
        `基于刚完成的业务模型，为「${settings.skill}」开发一个可执行的技能并安装：先准备技能任务，阅读操作清单和模板后实现，写 coverage 并收卷，通过后安装。网站 baseUrl 是 ${site}。`
      );
    } else {
      await expectTurn(
        'record-and-model',
        `请调用 appweave.capture，resourceId=${resourceId}，mode=record，durationMs=${settings.captureMs}。网站每隔400毫秒会查询条目，保持同一个标签。随后用真实 capture 任务 ID 调用 context.prepare，并读取任务书、schema和页面材料，完成逐页业务模型抽取，task.write 后 task.collect。必须至少包含真实证据支持的“条目”实体和“查询条目”操作，不能伪造证据，不用终端。`
      );
      const db = openTasks();
      let contextId = '';
      try {
        const context = db
          .prepare(
            "SELECT id FROM tasks WHERE kind='context' AND state='done' ORDER BY created_at DESC"
          )
          .get() as { id: string } | undefined;
        assert(context, 'the real model must complete native context collection');
        contextId = context.id;
      } finally {
        db.close();
      }
      await expectTurn(
        'skill',
        `请用已完成业务模型 contextId=${contextId} 调用 skills.prepare，然后按实际任务书、模板和来源开发一个可执行的只读技能 fixture-items，版本0.1.0。网站baseUrl=${site}，使用现有登录会话 fetch GET /api/items。必须提交完整的SKILL.md、skill.json、src/index.ts、scripts/run.ts及引用的runtime文件，覆盖真实查询操作；src/index.ts 导出 operations，按操作 ID 提供 async (input, ctx) 函数，返回含 runId（取自 ctx.runId）、operationId、status、complete 和 data 的原生 OperationResult。输入 schema 为内联 object，代码用全局 fetch 和 ctx.site.baseUrl，不能依赖外部模块或本机凭据。读取并遵守任务schema，完成coverage和原生收卷，通过后调用 skills.install。必须真实使用织语工具完成，不使用终端。`
      );
    }
    skillTask = await skillTaskId();
    installedPackage = await selected('appweave.');
    const installed = installedPackage.selection;
    assert('installationId' in installed, 'the generated plugin is installed for this user');
    if (!settings.site) {
      // A newly installed operation has no access until the fixture owner grants it.
      // Never grant access automatically for the interactive, user-supplied site.
      const installation = '/api/v1/standard-plugins/installations/' + installed.installationId;
      const { revision } = await api<{ revision: StandardRevision }>(installation);
      const declaration = releasePluginDeclaration(revision);
      assert(declaration?.specVersion === '1.1');
      assert.equal(installed.operations.length, 1);
      const query = declaration.capabilities.find((cap) => cap.id === installed.operations[0]);
      assert(query?.kind === 'tool' && query.effect === 'none' && query.permissions.length === 1);
      const permission = query.permissions[0]!;
      assert(permission.resourceType === 'session-browser' && permission.action === 'read');
      const grant = await api<{ allowed: boolean }>(installation + '/access', {
        digest: revision.digest,
        capability: query.id,
        choices: [{}],
        allowed: true
      });
      assert(grant.allowed, 'the isolated item query needs permission to read the tab');
      // Data that changes after generation proves the skill reads the site, not the capture.
      itemName = '织语验收条目-' + randomBytes(8).toString('hex');
    }
    before = requests.length;
    await expectTurn(
      'run',
      settings.site
        ? `运行刚安装的织语技能完成「${settings.skill}」：resourceId=${resourceId}，input=${settings.input}。只使用生成的插件，告诉我它实际返回了什么。`
        : `请发现并执行已选生成插件的查询条目工具，resourceId=${resourceId}，input={}。返回真实条目ID和名称。只使用生成插件，不使用其他浏览器或终端工具。`,
      installed
    );
  } catch (error) {
    // A failed turn is a result to record; its evidence is still collected.
    report.failures.push(failure(error));
  }
  const installed = installedPackage?.selection;
  // Evidence for review: the durable artifacts, not the model's description of them.
  try {
    const db = openTasks();
    try {
      const rows = db
        .prepare('SELECT id, kind, state, detail, created_at FROM tasks ORDER BY created_at')
        .all() as { id: string; kind: string; state: string; detail: string }[];
      report.tasks = rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        state: row.state,
        detail: JSON.parse(row.detail ?? 'null')
      }));
      const context = rows.filter((row) => row.kind === 'context' && row.state === 'done').at(-1);
      if (context) {
        const contextModel = JSON.parse(
          await readFile(join(taskRoot, 'tasks', context.id, 'context_model.json'), 'utf8')
        ) as { entities?: unknown[]; operations?: unknown[] };
        report.context = {
          id: context.id,
          entities: contextModel.entities ?? [],
          operations: contextModel.operations ?? []
        };
        const files = await copyTree(
          join(taskRoot, 'tasks', context.id),
          join(evidence, 'context'),
          2 * 1024 * 1024
        );
        await writeFile(join(evidence, 'context-files.json'), JSON.stringify(files, null, 2));
      }
      skillTask ||=
        rows.filter((row) => row.kind === 'skills' && row.state === 'done').at(-1)?.id ?? '';
      if (skillTask) {
        const skillRoot = join(taskRoot, 'tasks', skillTask, 'workspace');
        const files = await copyTree(join(skillRoot, 'outputs/05-skills'), join(evidence, 'skill'));
        const logs = await copyTree(
          join(skillRoot, 'logs/05-skills'),
          join(evidence, 'skill-logs'),
          1024 * 1024
        );
        const coverage = logs.find((file) => file.endsWith('coverage.json'));
        report.skill = {
          packageKey: installedPackage?.packageKey ?? '',
          files,
          coverage: coverage ? JSON.parse(await readFile(join(evidence, coverage), 'utf8')) : null
        };
      }
    } finally {
      db.close();
    }
    if (installed && 'installationId' in installed) {
      const receiptsRoot = join(
        root,
        'data/application-engine-evidence',
        installed.installationId,
        'runs'
      );
      const receipts = await Promise.all(
        (await readdir(receiptsRoot).catch(() => [])).map(
          async (file) =>
            JSON.parse(await readFile(join(receiptsRoot, file), 'utf8')) as {
              status: string;
              operation?: string;
              result?: unknown;
            }
        )
      );
      const completed = receipts.filter((receipt) => receipt.status === 'completed');
      report.execution = {
        started: receipts.length,
        completed: completed.length,
        results: completed
      };
      await writeFile(join(evidence, 'runtime-receipts.json'), JSON.stringify(receipts, null, 2), {
        mode: 0o600
      });
      assert(completed.length, 'the generated operation must actually execute');
      report.verified.push(
        `${completed.length} generated operation run(s) completed with a durable receipt`
      );
    } else assert.fail('the generated plugin is not installed for this user');
    if (!settings.site) {
      assert(resource, 'the browser resource was created');
      const completed = JSON.stringify(report.execution?.results ?? []);
      assert(
        completed.includes('fixture-item-001') && completed.includes(itemName),
        'the generated operation returns the live item, not the captured one'
      );
      assert(requests.length > before, 'the generated operation reaches the site');
      assert(
        requests.slice(before).every((cookie) => cookie.includes('weave_fixture=owned')),
        'the generated operation uses the signed-in tab'
      );
      const admission = await browser.service.applicationResourceAdmission({
        subjectId: owner.ownerId,
        resourceId: resource.resourceId,
        readOnly: true
      });
      await browser.provider.borrowApplicationPage(
        admission.binding,
        admission.assertCurrent,
        async (leased) => {
          const page = leased as Page;
          assert.equal(page.context().pages().length, 1, 'one existing tab is reused');
          await page.screenshot({ path: join(evidence, 'existing-tab.png') });
        }
      );
      assert(
        Boolean(settings.modelConfig) ||
          source.calls.some((call) => (call.billingReceipts ?? 0) > 0),
        'real model billing'
      );
      report.verified.push(
        'the live item, not the captured one, came back through the signed-in tab in one existing tab'
      );
    }
    if (report.context)
      report.verified.push(
        `${report.context.entities.length} entities and ${report.context.operations.length} operations modelled`
      );
  } catch (error) {
    report.failures.push(failure(error));
  }
  assert.equal(report.failures.length, 0, 'every turn and check succeeded');
  report.passed = true;
} catch (error) {
  report.failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
  console.error('APPWEAVE FAILED', report.failures.at(-1));
  process.exitCode = 1;
} finally {
  const calls = source.calls;
  const tokens = calls.reduce(
    (sum, call) => sum + (call.promptTokens ?? 0) + (call.completionTokens ?? 0),
    0
  );
  const truncated = calls.filter((call) => call.termination === 'max-tokens').length;
  const entityNames = (report.context?.entities ?? []).map((entity) =>
    JSON.stringify(entity).slice(0, 120)
  );
  const operationNames = (report.context?.operations ?? []).map((entry) =>
    JSON.stringify(entry).slice(0, 120)
  );
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  await writeFile(
    join(evidence, 'assessment.md'),
    [
      '# 织语真实模型验收记录',
      '',
      `- 模式：${report.mode}；模型：${report.model}；网站：${report.site}`,
      `- 结论：${report.passed ? '通过' : '未通过'}`,
      '',
      '## 各轮',
      ...report.turns.map(
        (item) => `- ${item.name}：${item.status}，${item.seconds} 秒，run ${item.runId}`
      ),
      '',
      '## 任务',
      ...(report.tasks as { kind: string; state: string; id: string }[]).map(
        (row) => `- ${row.kind}：${row.state}（${row.id}）`
      ),
      '',
      '## 语境模型',
      ...(report.context
        ? [
            `- 实体 ${report.context.entities.length} 个：${entityNames.join('、') || '无'}`,
            `- 操作 ${report.context.operations.length} 个：${operationNames.join('、') || '无'}`
          ]
        : ['- 未完成语境任务']),
      '',
      '## 技能与运行',
      ...(report.skill
        ? [
            `- 生成文件 ${report.skill.files.length} 个：${report.skill.files.join('、')}`,
            `- coverage：${JSON.stringify(report.skill.coverage)?.slice(0, 2000) ?? '无'}`
          ]
        : ['- 未产出技能']),
      `- 运行回执：${JSON.stringify(report.execution)?.slice(0, 4000) ?? '无'}`,
      '',
      '## 模型调用',
      `- ${calls.length} 次；token ${tokens}；因输出上限截断 ${truncated} 次`,
      `- 批准的调用：${report.approvals.length}；拒绝的调用：${report.refusedApprovals.join('、') || '无'}`,
      '',
      '## 已核实与失败',
      ...report.verified.map((item) => `- 已核实：${item}`),
      ...report.failures.map((item) => `- 失败：${item}`),
      ''
    ].join('\n'),
    { mode: 0o600 }
  );
  await host?.close();
  await source.close();
  if (website) await new Promise<void>((settle) => website.close(() => settle()));
  // The isolated root held a signed-in browser profile; it never outlives the run.
  await rm(root, { recursive: true, force: true });
  console.log(report.passed, report.failures, report.verified, join(evidence, 'assessment.md'));
}

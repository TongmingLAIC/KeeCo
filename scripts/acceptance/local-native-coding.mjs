// Real personal-local host, SQLite owner, HTTP, browser and model protocol.
// Every business record, attachment and credential lives under a disposable root.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { ProviderCredentialResolver } from '@keeco/model-gateway';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

await mkdir(resolve('.local'), { recursive: true });
const root = await realpath(await mkdtemp(resolve('.local/isolated-native-coding-')));
const repository = await realpath(await mkdtemp(join(tmpdir(), 'keeco-coding-source-')));
const git = (...args) => promisify(execFile)('git', args, { cwd: repository });
const artifacts = resolve('.local/local-coding-acceptance');
await mkdir(artifacts, { recursive: true });
const report = {
  isolated: true,
  provider: 'loopback protocol fixture (no cloud/model service)',
  checks: [],
  pageErrors: [],
  passed: false,
  cleaned: false
};
const check = (name) => {
  report.checks.push(name);
  console.log(`PASS ${name}`);
};
const hosts = [];
let browser;
const seen = [];
let scenario;
const provider = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(req.headers.authorization, 'Bearer isolated-test-key');
    seen.push(body);
    const step = body.tools?.length ? scenario?.steps[0] : undefined;
    if (step?.before) await step.before(body);
    const delta = step
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `fixture-call-${seen.length}`,
              type: 'function',
              function: {
                name: step.id.replaceAll('.', '_'),
                arguments: JSON.stringify(
                  typeof step.args === 'function' ? step.args(body) : (step.args ?? {})
                )
              }
            }
          ]
        }
      : { role: 'assistant', content: '本地工具任务已完成。' };
    if (step)
      assert.ok(
        body.tools?.some((t) => t.function?.name === step.id.replaceAll('.', '_')),
        `Tool not discovered: ${step.id}; available=${JSON.stringify(body.tools?.map((t) => t.function?.name))}`
      );
    if (step) scenario.steps.shift();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { index: 0, delta, finish_reason: null },
      { index: 0, delta: {}, finish_reason: step ? 'tool_calls' : 'stop' }
    ])
      res.write(
        `data: ${JSON.stringify({ id: 'protocol-fixture', object: 'chat.completion.chunk', model: 'local-wire', choices: [choice] })}\n\n`
      );
    res.end('data: [DONE]\n\n');
  } catch (error) {
    report.fixtureError = String(error);
    res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise((done) => provider.listen(0, '127.0.0.1', done));
const providerOrigin = `http://127.0.0.1:${provider.address().port}`;
const freePort = async () => {
  const s = createServer();
  await new Promise((done) => s.listen(0, '127.0.0.1', done));
  const port = s.address().port;
  await new Promise((done) => s.close(done));
  return port;
};
const request = async (host, path, data, options = {}) => {
  const res = await fetch(`${host.origin}${path}`, {
    method: data === undefined ? 'GET' : 'POST',
    headers: {
      origin: host.origin,
      cookie: host.cookie ?? '',
      'content-type': 'application/json',
      ...options.headers
    },
    ...(data === undefined ? {} : { body: JSON.stringify(data) })
  });
  const body = await res.json();
  assert.equal(res.status, options.status ?? 200, `${path}: ${JSON.stringify(body)}`);
  return body;
};
const boot = async (host) => {
  host.runtime = await startPersonalLocal(host.config, {
    admissionRuns: true,
    hostKey: host.vault,
    staticRoot: resolve('dist/client')
  });
  const res = await fetch(`${host.origin}/api/v1/auth/local-default`, {
    method: 'POST',
    headers: {
      origin: host.origin,
      'content-type': 'application/json',
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.runtime.issueLocalBootstrapProof()
    },
    body: '{}'
  });
  assert.equal(res.status, 200, await res.clone().text());
  host.cookie = res.headers.get('set-cookie').split(';')[0];
  host.me = await request(host, '/api/v1/me');
};
const makeHost = async (name) => {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const key = randomBytes(32);
  const host = {
    name,
    origin,
    vault: {
      id: name,
      state: async () => 'available',
      current: async () => ({ keyId: name, key }),
      historical: async () => null,
      close: async () => {},
      chooseProjectDirectory: async () => repository
    },
    config: configSchema.parse({
      server: { port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `acceptance_${name}_${randomBytes(6).toString('hex')}`
      },
      personal: { dataRoot: join(root, name) },
      artifacts: { directory: join(root, `${name}-attachments`) },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'error' }
    })
  };
  hosts.push(host);
  await boot(host);
  return host;
};
const seedModel = async (host) => {
  const catalog = host.runtime.runtime.context.personalLocalModelCatalog.catalog;
  const providerId = newEntityId(),
    modelId = newEntityId(),
    tenantId = host.me.tenantId;
  await catalog.createProvider({
    id: providerId,
    tenantId,
    providerKey: 'local-wire',
    name: '隔离联调模型',
    baseUrl: providerOrigin,
    credentialRef: new ProviderCredentialResolver(await host.runtime.secrets.box()).seal(
      'isolated-test-key'
    ),
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active',
    ownerUserId: null
  });
  await catalog.createModel({
    id: modelId,
    tenantId,
    providerId,
    ownerUserId: null,
    modelId: 'local-wire',
    legacyModelIds: [],
    upstreamModelId: 'local-wire',
    upstreamModelName: null,
    baseModelName: null,
    name: { zh: '隔离联调模型' },
    modelVendor: null,
    modelTypes: ['chat'],
    modelFeatures: [],
    protocolCapabilities: null,
    webSearchEnabled: false,
    contextLength: null,
    maxOutputTokens: null,
    modelSource: null,
    pricing: null,
    status: 'enabled'
  });
  await catalog.createManualRoute({
    tenantId,
    modelCatalogId: modelId,
    providerId,
    upstreamModelId: 'local-wire',
    priority: 100,
    weight: 100,
    complianceTags: [],
    protocolCapabilities: null,
    protocol: 'openai.chat',
    status: 'enabled'
  });
};
const until = async (name, fn, timeout = 120000) => {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    if (report.fixtureError) throw new Error(report.fixtureError);
    last = await fn();
    if (last) return last;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`Timed out: ${name}; ${JSON.stringify(last)}`);
};
const settled = async (host, runId) =>
  until(`run ${runId}`, async () => {
    const run = await host.runtime.runs.store.getRun(runId);
    if (run?.status === 'failed') throw new Error(`Run failed: ${JSON.stringify(run)}`);
    return run?.status === 'succeeded' ? run : null;
  });

const lastTool = (body) => {
  const result = body.messages.filter((m) => m.role === 'tool').at(-1);
  assert.ok(result, 'model must receive tool evidence');
  const text =
    typeof result.content === 'string'
      ? result.content
      : result.content.map((b) => b.text ?? '').join('');
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
};
const execute = async (host, steps, text = '请用项目工具完成任务。', projectId) => {
  scenario = { steps: [...steps] };
  const draft = await request(host, '/api/v1/session-drafts', {}, { status: 201 });
  const accepted = await request(
    host,
    '/api/v1/session-inputs',
    {
      submissionToken: draft.submissionToken,
      kind: 'advance',
      text,
      ...(projectId ? { projectId } : {})
    },
    { status: 202 }
  );
  const sessionId = accepted.sessionId;
  const runId = await until(
    'tool run binding',
    async () => (await request(host, `/api/v1/sessions/${sessionId}`)).session.mainRunId
  );
  const run = await settled(host, runId);
  assert.equal(scenario.steps.length, 0);
  return { sessionId, runId, run };
};
try {
  await writeFile(join(repository, 'AGENTS.md'), 'Use node --test. Keep the add function pure.\n');
  await writeFile(join(repository, 'sum.mjs'), 'export const add = (a, b) => a - b;\n');
  await writeFile(
    join(repository, 'sum.test.mjs'),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './sum.mjs';\ntest('adds numbers', () => assert.equal(add(2, 3), 5));\n"
  );
  await writeFile(join(repository, '.env'), 'MUST_NOT_ENTER_SNAPSHOT=secret\n');
  await git('init', '-b', 'main');
  await git('add', 'sum.mjs', 'sum.test.mjs', 'AGENTS.md');
  await git(
    '-c',
    'user.name=Acceptance',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'baseline'
  );
  const host = await makeHost('native_coding');
  await seedModel(host);
  const chosen = await request(host, '/api/v1/projects/local-folder/choose', {});
  const { project } = await request(host, '/api/v1/projects/local-folder/create', {
    name: '原生编程验收',
    description: '',
    commandKey: 'native-coding',
    selectionToken: chosen.selection.token
  });
  let version;
  const operations = [
    'workspace.files.list',
    'workspace.files.read',
    'workspace.files.edit',
    'project.process.run',
    'git.diff'
  ];
  const task = await execute(
    host,
    [
      { id: 'tools.load', args: { names: operations } },
      { id: 'workspace.files.list' },
      { id: 'workspace.files.read', args: { path: 'sum.mjs' } },
      {
        id: 'project.process.run',
        before: (body) => {
          const file = lastTool(body);
          assert.ok(file.instructions?.[0]?.text.includes('node --test'), JSON.stringify(file));
          version = file.file.version;
        },
        args: {
          command: ['node', '--test', '--test-reporter=tap', 'sum.test.mjs'],
          timeoutMs: 10000
        }
      },
      {
        id: 'workspace.files.edit',
        before: (body) => {
          const failed = lastTool(body);
          assert.equal(failed.result?.exitCode, 1, JSON.stringify(failed));
          assert.ok(failed.result.stdout.text.includes('not ok'));
          check('native tool receives real failing test output');
        },
        args: () => ({
          path: 'sum.mjs',
          oldString: 'a - b',
          newString: 'a + b',
          expectedVersion: version
        })
      },
      {
        id: 'project.process.run',
        args: {
          command: ['node', '--test', '--test-reporter=tap', 'sum.test.mjs'],
          timeoutMs: 10000
        }
      },
      {
        id: 'git.diff',
        before: (body) => {
          const passed = lastTool(body);
          assert.equal(passed.result?.exitCode, 0, JSON.stringify(passed));
          assert.equal(passed.sourceCurrent, true);
          assert.ok(passed.result.stdout.text.includes('ok 1'));
          check('native edit fixes original code and real test passes');
        },
        args: { path: 'sum.mjs' }
      },
      {
        id: 'workspace.files.read',
        before: (body) => {
          assert.ok(
            lastTool(body).patch.includes('+export const add = (a, b) => a + b;'),
            JSON.stringify(lastTool(body))
          );
          check('native review receives actual Git diff');
        },
        args: { path: 'sum.mjs' }
      }
    ],
    '读取项目指令和代码，运行测试，修复后重测并审查差异。',
    project.id
  );
  assert.ok((await readFile(join(repository, 'sum.mjs'), 'utf8')).includes('a + b'));
  const reviewUrl = `/api/v1/projects/${project.id}/workspace/executions`;
  let review = await request(host, reviewUrl);
  assert.equal(review.executions.length, 2);
  assert.equal(review.executions[0].result.exitCode, 0);
  assert.equal(review.executions[0].sourceCurrent, true);
  assert.equal(review.executions[1].sourceCurrent, false);
  check('review distinguishes passed current source from failed old source');

  // Exercise real containment and durable invocation replay at the trusted plugin seam.
  const service = host.runtime.runtime.context.workspaceExecution;
  const actor = { tenantId: host.me.tenantId, userId: host.me.id };
  const base = {
    actor,
    projectId: project.id,
    sessionId: task.sessionId,
    runId: newEntityId(),
    callId: 'containment',
    timeoutMs: 10000,
    validate: async () => {
      await host.runtime.runtime.context.localProjectFolders.access(actor, project.id);
    }
  };
  const command = [
    'node',
    '-e',
    "const fs=require('fs');const assert=require('assert/strict');assert.equal(fs.existsSync('.env'),false);assert.equal(fs.existsSync('.git'),false);assert.equal(fs.existsSync('generated.txt'),false);fs.writeFileSync('generated.txt','sandbox only');console.log('contained');"
  ];
  const first = await service.run({ ...base, command });
  assert.equal(first.result?.exitCode, 0, JSON.stringify(first));
  assert.equal((await service.run({ ...base, command })).id, first.id);
  await assert.rejects(readFile(join(repository, 'generated.txt')));
  check(
    'sandbox excludes credentials and Git, discards generated files, replays receipt without rerunning'
  );
  const timeout = await service.run({
    ...base,
    callId: 'timeout',
    timeoutMs: 1000,
    command: ['node', '-e', 'setInterval(()=>{},1000)']
  });
  assert.equal(timeout.result?.timedOut, true, JSON.stringify(timeout));
  check('real container timeout recorded');
  let valid = true;
  const pending = service.run({
    ...base,
    callId: 'revoked',
    command: ['node', '-e', 'setInterval(()=>{},1000)'],
    validate: async () => {
      if (!valid) throw Error('revoked');
      await base.validate();
    }
  });
  setTimeout(() => {
    valid = false;
  }, 1500);
  const revoked = await pending;
  assert.equal(revoked.status, 'interrupted');
  check('revoked authorization interrupts execution');
  const noisy = await service.run({
    ...base,
    callId: 'output',
    command: ['node', '-e', "process.stdout.write('x'.repeat(150000));process.exitCode=7;"]
  });
  assert.equal(noisy.result?.exitCode, 7);
  assert.equal(noisy.result.stdout.truncated, true);
  check('bounded output and nonzero exit code retained');

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1512, height: 982 } });
  await context.addCookies([
    {
      name: host.cookie.split('=')[0],
      value: host.cookie.split('=').slice(1).join('='),
      url: host.origin
    }
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => report.pageErrors.push(String(error)));
  await page.goto(`${host.origin}/session?project=${project.id}`, { waitUntil: 'networkidle' });
  const welcome = page.getByRole('heading', { name: '欢迎使用 KeeCo', exact: true });
  if (await welcome.isVisible()) {
    await page.keyboard.press('Escape');
    await welcome.waitFor({ state: 'hidden' });
  }
  await page.getByRole('tab', { name: '文件', exact: true }).click();
  await page
    .getByRole('tree', { name: '项目文件' })
    .getByText('sum.mjs', { exact: true })
    .click({ button: 'right' });
  await page.getByRole('menuitem', { name: '源代码管理', exact: true }).click();
  await page
    .getByRole('tree', { name: 'Git 变更文件' })
    .getByRole('treeitem', { name: '未暂存: sum.mjs', exact: true })
    .getByText('sum.mjs', { exact: true })
    .click();
  await page.locator('.project-diff [data-diff-type]').waitFor();
  await page
    .locator('.project-diff')
    .getByText('export const add = (a, b) => a + b;', { exact: false })
    .waitFor();
  assert.ok(await page.getByRole('navigation', { name: '会话历史' }).isVisible());
  await page.screenshot({ path: join(artifacts, 'native-code-diff.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '执行记录', exact: true }).click();
  await page.getByRole('region', { name: '项目执行记录' }).waitFor();
  await page.getByText('退出码 0', { exact: false }).first().waitFor();
  await page.getByText('源码已变化，需要重新验证', { exact: false }).first().waitFor();
  const longOutput = page.getByLabel('标准输出内容').filter({ hasText: 'x'.repeat(100) });
  const outputBounds = await longOutput.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    maximum: parseFloat(globalThis.getComputedStyle(element).maxBlockSize),
    textLength: element.textContent.length
  }));
  assert.ok(outputBounds.clientHeight > 0 && outputBounds.clientHeight <= outputBounds.maximum);
  assert.ok(
    outputBounds.scrollHeight > outputBounds.clientHeight && outputBounds.textLength > 10000
  );
  await longOutput.focus();
  await longOutput.press('End');
  await until('keyboard scroll in retained command output', () =>
    longOutput.evaluate((element) => element.scrollTop > 0)
  );
  check('long output remains complete within a bounded keyboard-scrollable region');
  await page.screenshot({ path: join(artifacts, 'execution-review.png'), animations: 'disabled' });
  assert.deepEqual(report.pageErrors, []);
  check('shared session UI shows actual command receipts and stale source warnings');
  report.sessionId = task.sessionId;
  report.image = review.executions[0].result.image;
  report.realModel = false;
  report.realDocker = true;
  report.passed = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  process.exitCode = 1;
  console.error(error);
} finally {
  await browser?.close();
  for (const host of hosts) await host.runtime?.close();
  await new Promise((done) => provider.close(done));
  await rm(root, { recursive: true, force: true });
  await rm(repository, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
}

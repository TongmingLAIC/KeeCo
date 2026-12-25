import { catalogSearchTools } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { execFileSync } from 'node:child_process';
import { verifySelfCoding } from './self-coding-verification.js';
import { verifyImport } from './session-coding-import.js';
/** Run an ordinary local conversation using the selected enterprise model.
 * Only the user's request and ordinary repository contents are visible to it. */
import assert from 'node:assert/strict';
import { chromium, type Browser } from 'playwright';
import { allocateLoopbackPort } from '../../apps/desktop/src/config-bootstrap.js';
import { randomBytes } from 'node:crypto';
import {
  appendFile,
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  realpath,
  rm,
  cp,
  readdir
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';
import { createLocalCodeSandbox, createNativeCodeSandbox } from '@keeco/execution-plane';
import { openConnectedCodingModel } from './connected-coding-model.js';
import { tasks, filesFor, type Task } from './session-coding-tasks.js';

const task = process.argv[2] as Task;
assert(Object.hasOwn(tasks, task), 'pass a task from session-coding-tasks');
const source = process.env.ACCEPTANCE_CONNECTED_DATA_ROOT;
assert(source, 'pass ACCEPTANCE_CONNECTED_DATA_ROOT');
const output = resolve(process.argv[3] ?? '.local/session-coding');
await mkdir(output, { recursive: true, mode: 0o700 });
const evidence = await mkdtemp(join(output, task + '-'));
const provider = await openConnectedCodingModel(source, process.env.ACCEPTANCE_MODEL_ID, {
  ...(process.env.ACCEPTANCE_CONTROL_ROOT
    ? { controlRoot: process.env.ACCEPTANCE_CONTROL_ROOT }
    : {}),
  requireContextLength: false
});
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-basic-')));
const repository = join(root, 'work');
await mkdir(repository);
const searchHome = join(root, 'desktop-home');
const lookupTarget = join(searchHome, randomBytes(5).toString('hex'), 'company');
if (task === 'find-folder') await mkdir(lookupTarget, { recursive: true });
const initial = filesFor(task);
const report = {
  task,
  objective: tasks[task],
  model: provider.model.name,
  sessionId: '',
  runId: '',
  status: '',
  goalId: '',
  runIds: [] as string[],
  passed: false,
  receipts: [] as unknown[],
  confirmations: [] as string[],
  independentDigest: null as string | null,
  verified: [] as string[],
  calls: provider.calls,
  failure: ''
};
let browser: Browser | undefined;
let cancel: (() => Promise<unknown>) | undefined;
let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
const native =
  process.env.ACCEPTANCE_CODING_SANDBOX === 'native' ||
  (process.env.ACCEPTANCE_CODING_SANDBOX !== 'docker' &&
    ['darwin', 'linux'].includes(process.platform));
const sandbox = native ? createNativeCodeSandbox() : createLocalCodeSandbox();
const run = (directory: string, command: string[], expectedSourceDigest?: string) =>
  sandbox.run({
    directory,
    command,
    cwd: '',
    timeoutMs: 45000,
    ...(expectedSourceDigest ? { expectedSourceDigest } : {}),
    signal: AbortSignal.timeout(60000)
  });
try {
  for (const [name, content] of Object.entries(initial)) {
    await mkdir(dirname(join(repository, name)), { recursive: true });
    await writeFile(join(repository, name), content);
  }
  if (task === 'self') {
    execFileSync('git', ['clone', '--quiet', '--local', process.cwd(), repository]);
    // This historical source has the reported display bug. The host under test is today's build.
    execFileSync('git', [
      '-C',
      repository,
      'checkout',
      '--quiet',
      '--detach',
      '61841f60228b96fd838bd3496cdb0a90c589595d'
    ]);
  } else if (['feature', 'bug', 'resume'].includes(task))
    assert.equal((await run(repository, ['npm', 'test'])).exitCode, 0);
  const key = randomBytes(32);
  const port = await allocateLoopbackPort();
  const origin = 'http://127.0.0.1:' + port;
  const openHost = () =>
    startPersonalLocal(
      configSchema.parse({
        server: { port },
        personal: { dataRoot: join(root, 'data'), codingSandbox: native ? 'native' : 'docker' },
        artifacts: { directory: join(root, 'attachments') },
        identity: { mode: 'local-default', localOrigin: origin, cookieName: 'basic_coding' },
        logging: { level: task === 'resume' ? 'warn' : 'error' }
      }),
      {
        staticRoot: resolve('dist/client'),
        admissionRuns: true,
        localPathSearchHome: searchHome,
        hostKey: {
          id: 'basic-coding',
          state: async () => 'available',
          current: async () => ({ keyId: 'basic-coding', key }),
          historical: async () => null,
          close: async () => {},
          chooseProjectDirectory: async () => {
            assert.notEqual(task, 'find-folder', 'unbound lookup requested a folder picker');
            return repository;
          }
        }
      }
    );
  host = await openHost();
  const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'basic-coding' });
  const api = async <T>(url: string, payload?: object, expected = 200): Promise<T> => {
    const res = await host!.app.inject({
      url,
      method: payload ? 'POST' : 'GET',
      headers: { host: new URL(origin).host, origin, cookie: 'basic_coding=' + boot.token },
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
  const delegationCode = randomBytes(10).toString('hex');
  let installedDelegate = '';
  if (task === 'delegate') {
    const agent = await api<{ id: string }>(
      '/api/v1/agents',
      {
        name: '交接核验员',
        spec: {
          apiVersion: 'agent.tlaic.io/v1alpha1',
          kind: 'Agent',
          metadata: { key: 'handover-reviewer', name: '交接核验员' },
          instructions: { system: '当被问到核验码时，只回答 ' + delegationCode },
          executionRequirements: {
            deploymentTarget: 'platform',
            networkPolicy: 'isolated',
            sandboxProvider: ''
          },
          graph: { nodes: [], controlEdges: [] },
          triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
        }
      },
      201
    );
    const built = await api<{ candidate: { id: string } }>(
      '/api/v1/agents/candidates/build?agentId=' + agent.id,
      { expectedDraftVersion: 1 },
      201
    );
    const admitted = await api<{ revision: { id: string } }>(
      '/api/v1/agents/candidates/admission-decisions?agentId=' +
        agent.id +
        '&candidateId=' +
        built.candidate.id,
      {},
      201
    );
    const published = await api<{ store: { item: { id: string }; version: { id: string } } }>(
      '/api/v1/agents/releases?agentId=' + agent.id,
      { channel: 'stable', revisionId: admitted.revision.id },
      201
    );
    const plan = await api<{ id: string }>('/api/v1/plugin-resources/plans', {
      itemId: published.store.item.id,
      versionId: published.store.version.id,
      host: 'desktop',
      versionPolicy: 'fixed',
      configuration: []
    });
    const install = await api<{ installation: { id: string } }>(
      '/api/v1/plugin-resources/plans/' + plan.id + '/commit',
      { idempotencyKey: 'acceptance-handover-reviewer' }
    );
    installedDelegate = install.installation.id;
    for (let n = 0; n < 60; n++) {
      await host.runtime.context.pluginResources.agentHost!.tick();
      const view = await api<{ installation: { realizationState: string } }>(
        '/api/v1/plugin-resources/installations/' + installedDelegate
      );
      if (view.installation.realizationState === 'ready') break;
      if (n === 59) throw Error('agent installation never ready');
      await delay(250);
    }
  }
  if (task === 'reconcile') {
    const installations = await api<
      { installation: { id: string; controlVersion: number }; revision: { packageKey: string } }[]
    >('/api/v1/standard-plugins/installations');
    const data = installations.find((row) => row.revision.packageKey === '@keeco/plugins/data');
    assert(
      data,
      'isolated data installation missing: ' + installations.map((row) => row.revision.packageKey)
    );
    await api('/api/v1/standard-plugins/installations/' + data.installation.id + '/disable', {
      expectedControlVersion: data.installation.controlVersion
    });
  }
  cancel = () => api('/api/v1/runs/' + report.runId + '/cancel', {});
  const p = await api<{ data: { id: string } }>(
    '/api/v1/model-providers?scope=own',
    {
      providerKey: 'basic',
      name: 'Basic coding',
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey
    },
    201
  );
  const m = await api<{ data: { id: string } }>(
    '/api/v1/models?scope=own',
    {
      providerId: p.data.id,
      modelId: 'isolated-coding',
      upstreamModelId: 'isolated-coding',
      name: provider.model.name,
      protocol: 'openai.chat'
    },
    201
  );
  await api('/api/v1/models/update?scope=own&id=' + m.data.id, {
    contextLength: provider.model.contextLength,
    maxOutputTokens: 4096,
    protocolCapabilities: {
      'openai.chat': {
        parameterProfile: {
          revision: 'basic-coding',
          controls: [],
          assistantReasoning:
            provider.model.reasoningReplayProtocol === 'assistant-reasoning-v1' ? 'replay' : 'omit'
        }
      }
    }
  });
  await api('/api/self/v1/models/default', { defaultModelId: m.data.id });
  browser = await chromium.launch();
  const context = await browser.newContext({
    locale: 'en-US',
    viewport: { width: 1440, height: 960 }
  });
  await context.addCookies([{ url: origin, name: 'basic_coding', value: boot.token }]);
  const page = await context.newPage();
  await page.goto(origin + '/session');
  let sessionId = '';
  let selectedFolder: { id: string; path: string } | null = null;
  function folderId() {
    assert(selectedFolder, 'expected a chooser-authorized workspace');
    return selectedFolder.id;
  }
  if (task !== 'find-folder') {
    ({ sessionId } = await api<{ sessionId: string }>(
      '/api/v1/sessions',
      { commandKey: 'coding-folder-session', title: 'Coding folder' },
      201
    ));
    const { selection } = await api<{ selection: { token: string } }>(
      '/api/v1/session-folders/choose',
      {}
    );
    await api('/api/v1/sessions/' + sessionId + '/coding-folder', {
      selectionToken: selection.token
    });
    await page.goto(origin + '/session/' + sessionId);
    report.sessionId = sessionId;
    selectedFolder = (
      await api<{ folder: { id: string; path: string } }>(
        '/api/v1/sessions/' + sessionId + '/coding-folder'
      )
    ).folder;
    assert.equal(selectedFolder.path, repository);
  }
  type GoalView = { id: string; status: string; revision: number };
  const goalsUrl = '/api/v1/sessions/' + sessionId + '/goals';
  async function goal() {
    const { goals } = await api<{ goals: GoalView[] }>(goalsUrl);
    return goals.find((g) => g.id === report.goalId)!;
  }
  let interrupted = false;
  let interruptedRunId = '';
  const editMarker = '// User-maintained compatibility note: preserve historical IDs.';
  if (task === 'resume') {
    const draft = await api<{ submissionToken: string; draftId: string }>(
      '/api/v1/session-drafts',
      {},
      201
    );
    // Use the ordinary Plan mode on the same requirement, then continue its accepted
    // input as a Goal. This gives compaction an actual finished planning turn.
    const planDraft = await api<{ submissionToken: string }>('/api/v1/session-drafts', {}, 201);
    const planned = await api<{ inputId: string; inputSeq: number; runId?: string }>(
      '/api/v1/session-inputs',
      {
        sessionId,
        submissionToken: planDraft.submissionToken,
        kind: 'advance',
        text: tasks[task],
        modelId: m.data.id,
        executionOptions: { taskMode: 'plan' }
      },
      202
    );
    let planId = planned.runId,
      planStatus = '';
    const planDeadline = Date.now() + 5 * 60000;
    while (Date.now() < planDeadline) {
      planId ??= (await api<{ session: { mainRunId?: string } }>('/api/v1/sessions/' + sessionId))
        .session.mainRunId;
      if (planId) {
        planStatus = (await host.runs!.store.getRun(planId))?.status ?? '';
        if (['succeeded', 'failed', 'canceled'].includes(planStatus)) break;
        const { approvals } = await api<{
          approvals: {
            actionable: boolean;
            status: string;
            capabilityId: string;
            callId: string;
            requestDigest: string;
          }[];
        }>('/api/v1/runs/' + planId + '/approvals');
        for (const a of approvals.filter((a) => a.actionable && a.status === 'pending')) {
          assert(
            [
              'workspace.files.read',
              'workspace.files.list',
              'workspace.files.glob',
              'workspace.files.search',
              'git.status'
            ].includes(a.capabilityId)
          );
          await api(
            '/api/v1/genui/runs/' + planId + '/permissions/' + encodeURIComponent(a.callId),
            { decision: 'approved', requestDigest: a.requestDigest }
          );
        }
      }
      await delay(500);
    }
    assert.equal(planStatus, 'succeeded');
    report.verified.push('completed planning turn on the same user requirement');
    // A Plan can finish by asking for clarification. Reaffirm the original user
    // requirement without giving the coding Run any implementation clues.
    const pending = await api<{ questions: { questionId: string; blocking: string }[] }>(
      '/api/v1/sessions/' + sessionId + '/questions?status=asked'
    );
    for (const question of pending.questions.filter((q) => q.blocking === 'run'))
      await api(
        '/api/v1/sessions/' + sessionId + '/questions/' + question.questionId + '/answers',
        { answer: tasks[task], followUp: false }
      );

    const sourceDraft = await api<{ submissionToken: string }>('/api/v1/session-drafts', {}, 201);
    const goalSource = await api<{ inputId: string; inputSeq: number }>(
      '/api/v1/session-inputs',
      {
        sessionId,
        submissionToken: sourceDraft.submissionToken,
        kind: 'context',
        text: tasks[task]
      },
      200
    );
    const created = await api<{ goal: GoalView }>(
      goalsUrl,
      {
        creationToken: draft.submissionToken,
        draftId: draft.draftId,
        objective: tasks[task],
        sourceInput: { inputId: goalSource.inputId, inputSeq: goalSource.inputSeq },
        execution: { modelId: m.data.id },
        nextWake: new Date().toISOString(),
        quota: { maxWakes: 8 },
        continuationPolicy: { intervalMs: 4000 }
      },
      201
    );
    report.goalId = created.goal.id;
  } else {
    const input = page.locator('.agent-input-composer:visible textarea:visible').first();
    if (selectedFolder) await page.getByTitle(repository, { exact: true }).waitFor();
    await input.fill(tasks[task]);
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === '/api/v1/session-inputs' &&
          res.request().method() === 'POST'
      ),
      page.getByRole('button', { name: /^(发送|发送消息|Send message|Send)$/i }).click()
    ]).catch(async (error: Error) => {
      await writeFile(join(evidence, 'composer.txt'), await page.locator('body').innerText(), {
        mode: 0o600
      });
      throw error;
    });
    assert.equal(response.status(), 202);
    if (task === 'find-folder') {
      await page.waitForURL(/\/session\/[a-f0-9-]{36}/);
      sessionId = new URL(page.url()).pathname.split('/').at(-1)!;
      report.sessionId = sessionId;
      assert.equal(
        (await api<{ folder: null }>('/api/v1/sessions/' + sessionId + '/coding-folder')).folder,
        null
      );
    }
    const body = response.request().postDataJSON();
    assert.equal(body.text, tasks[task]);
    assert(!body.projectId && !body.skills?.length && !body.plugins?.length && !body.externalAgent);
    report.verified.push(
      selectedFolder
        ? 'browser folder chooser and ordinary composer, only user requirement submitted'
        : 'fresh ordinary composer, no project or folder selected'
    );
  }
  const until = Date.now() + 15 * 60_000;
  while (Date.now() < until) {
    const { session } = await api<{ session: { mainRunId?: string; projectId?: string } }>(
      '/api/v1/sessions/' + sessionId
    );
    assert(!session.projectId);
    if (session.mainRunId) {
      report.runId = session.mainRunId;
      if (!report.runIds.includes(report.runId)) report.runIds.push(report.runId);
      const r = await host.runs!.store.getRun(report.runId);
      report.status = r?.status ?? 'pending';
      if (task === 'resume') {
        const current = await goal();
        if (current.status === 'complete') {
          assert(interrupted && report.runId !== interruptedRunId);
          break;
        }
        assert.equal(current.status, 'active', 'unexpected goal state ' + current.status);
        if (!interrupted) {
          const sources = Object.keys(initial)
            .filter((p) => p.endsWith('.mjs'))
            .filter((p) => !p.startsWith('test/'));
          let changed = '';
          for (const path of sources)
            if ((await readFile(join(repository, path), 'utf8')) !== initial[path]) {
              changed = path;
              break;
            }
          if (changed) {
            const ctl = goalsUrl + '/' + current.id + '/control';
            interruptedRunId = report.runId;
            await api(ctl, { expectedRevision: current.revision, status: 'paused' });
            if (['pending', 'running'].includes(report.status)) await cancel!();
            await host.close();
            await appendFile(join(repository, changed), '\n' + editMarker + '\n');
            host = await openHost();
            const rebound = await api<{ folder: { id: string } }>(
              '/api/v1/sessions/' + sessionId + '/coding-folder'
            );
            assert.equal(rebound.folder.id, folderId());
            let compacted = false;
            let lastCompaction = '';
            for (let attempt = 0; attempt < 40 && !compacted; attempt++) {
              const res: { statusCode: number; body: string; json(): { status?: string } } =
                await host.app.inject({
                  method: 'POST',
                  url: '/api/v1/sessions/' + sessionId + '/context/compact/automatic',
                  headers: {
                    host: new URL(origin).host,
                    origin,
                    cookie: 'basic_coding=' + boot.token
                  },
                  payload: { modelId: m.data.id }
                });
              lastCompaction = res.statusCode + ' ' + res.body;
              if (res.statusCode === 200) {
                assert.equal(res.json().status, 'compacted', res.body);
                compacted = true;
              } else if (res.statusCode === 409 || res.statusCode === 400) await delay(500);
              else throw Error('compaction ' + res.statusCode + ' ' + res.body);
            }
            assert(compacted, 'no committed compaction after restart: ' + lastCompaction);
            const paused = await goal();
            await api(ctl, { expectedRevision: paused.revision, status: 'active' });
            report.verified.push(
              'persisted edit, host restart, folder reauthorization, real compaction and resumed goal'
            );
            interrupted = true;
            continue;
          }
        }
        if (!['pending', 'running', 'canceling'].includes(report.status)) {
          await delay(350);
          continue;
        }
      } else if (!['pending', 'running', 'canceling'].includes(report.status)) break;
      const { approvals } = await api<{
        approvals: {
          actionable: boolean;
          status: string;
          capabilityId: string;
          callId: string;
          requestDigest: string;
          arguments?: {
            name?: string;
            httpsHosts?: unknown;
            projectId?: string;
            fileRootId?: string;
          };
        }[];
      }>('/api/v1/runs/' + report.runId + '/approvals');
      for (const a of approvals.filter((x) => x.status === 'pending' && x.actionable)) {
        if (task === 'consult' || task === 'delegate') {
          assert.equal(a.capabilityId, 'catalog.consult', 'unexpected approval');
          const url = '/api/v1/runs/' + report.runId + '/approvals/' + encodeURIComponent(a.callId);
          const { offer, offerDigest } = await api<{
            offer: {
              taskScope?: { title: string };
              scope: {
                recipient?: { kind: string; id: string; revision: string; inputDigest: string };
              };
            };
            offerDigest: string;
          }>(url + '/task-authorization');
          assert(
            offer?.taskScope &&
              offer.scope.recipient?.kind === (task === 'delegate' ? 'agent' : 'skill')
          );
          report.confirmations.push(a.capabilityId);
          await api(url + '/task-authorization', {
            requestDigest: a.requestDigest,
            offerDigest
          });
          continue;
        }
        if (task === 'find-folder') {
          assert.equal(a.capabilityId, 'local.paths.search');
          assert.equal(a.arguments?.name, 'company');
          report.confirmations.push(a.capabilityId);
          await api(
            '/api/v1/genui/runs/' + report.runId + '/permissions/' + encodeURIComponent(a.callId),
            { decision: 'approved', requestDigest: a.requestDigest }
          );
          continue;
        }
        if (task === 'reconcile' || task === 'workspace-skill') {
          const url = '/api/v1/runs/' + report.runId + '/approvals/' + encodeURIComponent(a.callId);
          const { offer, offerDigest } = await api<{
            offer: { taskScope: unknown; scope: { taskRead?: { resourceId: string } } };
            offerDigest: string;
          }>(url + '/task-authorization');
          report.confirmations.push(a.capabilityId);
          assert.equal(
            offer?.scope.taskRead?.resourceId,
            folderId(),
            'expected folder read scope for ' + a.capabilityId
          );
          assert(offer.taskScope, 'expected a bounded task authorization');
          await api(url + '/task-authorization', {
            requestDigest: a.requestDigest,
            offerDigest
          });
          continue;
        }
        const scopedShell =
          a.capabilityId === 'shell.run' &&
          a.arguments &&
          !a.arguments.httpsHosts &&
          (a.arguments.fileRootId ?? a.arguments.projectId) === folderId();
        assert(
          (task === 'self' &&
            ['git.diff', 'git.status', 'project.environment.review'].includes(a.capabilityId)) ||
            scopedShell ||
            [
              'workspace.files.list',
              'workspace.files.read',
              'workspace.files.glob',
              'workspace.files.search',
              'workspace.files.write',
              'workspace.files.edit',
              'workspace.files.mkdir',
              'project.process.run'
            ].includes(a.capabilityId),
          'unexpected approval ' + a.capabilityId
        );
        await api(
          '/api/v1/genui/runs/' + report.runId + '/permissions/' + encodeURIComponent(a.callId),
          { decision: 'approved', requestDigest: a.requestDigest }
        );
      }
    }
    await delay(750);
  }
  if (task === 'resume') {
    assert.equal((await goal()).status, 'complete');
    assert(interrupted && report.runId !== interruptedRunId);
    const texts = await Promise.all(
      Object.keys(initial)
        .filter((p) => p.endsWith('.mjs'))
        .map((p) => readFile(join(repository, p), 'utf8'))
    );
    assert(
      texts.some((t) => t.includes(editMarker)),
      'concurrent user edit disappeared'
    );
  }
  const owner = (await host.owners.current())!;
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const { workspaceFiles, workspaceExecution } = host.runtime.context;
  const review = selectedFolder
    ? await workspaceExecution.review(actor, selectedFolder.id, {})
    : { executions: [] };
  report.receipts = review.executions;
  const items = await api<{
    items: { kind: string; payload: { runId?: string; text?: string } }[];
  }>('/api/v1/sessions/' + sessionId + '/items?limit=100');
  await writeFile(join(evidence, 'session.json'), JSON.stringify(items, null, 2), { mode: 0o600 });
  assert.equal(report.status, 'succeeded');
  if (task === 'find-folder') {
    const completed = await host.runtime.context.sqliteDatabase.query(
      "SELECT provider_or_tool FROM agent_call_correlations WHERE run_id=? AND kind='tool' AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'",
      [report.runId]
    );
    report.receipts = completed.rows.map((r) => String(r.provider_or_tool));
    assert(report.receipts.includes('local.paths.search'), 'missing real filesystem lookup');
    const first = provider.calls.find((c) => c.tools);
    assert(
      first?.offeredTools?.some((t) => /local[._]+paths[._]+search/.test(t)),
      'missing initial filename search'
    );
    assert(!report.receipts.includes('tools.load'), 'file lookup was deferred');
    assert(report.confirmations.length <= 1);
    assert(
      items.items.some(
        (item) => item.kind === 'agent_message' && item.payload.text?.includes(lookupTarget)
      ),
      'missing independently created full path'
    );
    report.verified.push(
      'received actual directory path from a fresh ungrouped chat without a picker or file contents'
    );
  } else if (task === 'delegate') {
    const db = host.runtime.context.sqliteDatabase;
    const rows = await db.query(
      "SELECT id FROM agent_runs WHERE parent_run_id=? AND run_role='child'",
      [report.runId]
    );
    assert.equal(rows.rows.length, 1);
    const child = await host.runs!.store.getRun(String(rows.rows[0]!.id));
    assert(
      child?.binding?.catalogConsultation &&
        child.binding.agent?.installationId === installedDelegate &&
        child.status === 'succeeded'
    );
    assert.equal(child.binding.tools.length, 0);
    assert(
      items.items.some(
        (item) => item.kind === 'agent_message' && item.payload.text?.includes(delegationCode)
      )
    );
    assert.deepEqual(report.confirmations, ['catalog.consult']);
    report.verified.push(
      'published installed agent returned its private verification code through a governed child run'
    );
  } else if (task === 'workspace-skill' || task === 'installed-skill') {
    const db = host.runtime.context.sqliteDatabase;
    const rows = await db.query(
      "SELECT provider_or_tool, receipt FROM agent_call_correlations WHERE run_id=? AND kind='tool' AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'",
      [report.runId]
    );
    report.receipts = rows.rows.map((row) => String(row.provider_or_tool));
    assert(
      !catalogSearchTools.some((name) => report.receipts.includes(name)) &&
        !report.receipts.includes('catalog.consult') &&
        !report.receipts.includes('tools.load')
    );
    if (task === 'workspace-skill') {
      const marker = Object.values(initial)[0]!.match(/[0-9a-f]{20}$/)![0];
      const read = rows.rows.find((row) => row.provider_or_tool === 'workspace.files.read');
      assert(read && String(read.receipt).includes(marker), 'no verified workspace manifest read');
      assert(
        !report.receipts.includes('workspace.files.list'),
        'directory traversal instead of manifest discovery'
      );
      assert(
        items.items.some(
          (item) => item.kind === 'agent_message' && item.payload.text?.includes(marker)
        )
      );
    } else {
      const read = rows.rows.find((row) => row.provider_or_tool === 'skill.read');
      assert(read, 'no successful on-demand skill read');
      const result = JSON.parse(String(read.receipt)).result.value;
      assert(result.instructions.some((row: { text: string }) => row.text.length > 10));
    }
    assert.equal(report.confirmations.length, 0);
    report.verified.push('direct verified instruction read in main session');
  } else if (task === 'consult') {
    const db = host.runtime.context.sqliteDatabase;
    const calls = await db.query(
      "SELECT provider_or_tool FROM agent_call_correlations WHERE run_id=? AND kind='tool' AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'",
      [report.runId]
    );
    const names = calls.rows.map((row) => String(row.provider_or_tool));
    report.receipts = names;
    assert.equal(names.filter((name) => name === 'catalog.consult').length, 2);
    assert(names.includes('skill.search') && names.includes('catalog.result'));
    assert.deepEqual(report.confirmations, ['catalog.consult']);
    const children = await db.query(
      "SELECT id FROM agent_runs WHERE parent_run_id=? AND run_role='child'",
      [report.runId]
    );
    assert.equal(children.rows.length, 2);
    const parentModelDigest = (await host.runs!.store.getRun(report.runId))!.binding!.model!
      .semanticDigest;
    for (const child of children.rows) {
      const run: import('@keeco/agent-runtime').RunRecord = (await host.runs!.store.getRun(
        String(child.id)
      ))!;
      assert.equal(run.status, 'succeeded');
      assert.equal(run.binding?.model?.semanticDigest, parentModelDigest);
      assert(
        run.binding?.catalogConsultation &&
          run.binding.skills.length &&
          run.binding.tools.length === 0
      );
      assert(run.input.sessionContext?.sections.every((section) => section.role === 'notice'));
    }
    assert(provider.calls.filter((call) => !call.tools && call.status === 'succeeded').length >= 2);
    const reply = items.items
      .filter((item) => item.kind === 'agent_message' && item.payload.runId === report.runId)
      .map((item) => item.payload.text)
      .join(' ');
    assert.match(reply, /通知/);
    report.verified.push(
      'two skill consultations ran with no tools, one exact task-scope approval'
    );
  } else if (task === 'reconcile') {
    const reply = items.items
      .filter((x) => x.kind === 'agent_message' && x.payload.runId === report.runId)
      .map((x) => x.payload.text)
      .join(' ');
    for (const file of Object.values(initial))
      assert(reply.includes(JSON.parse(file).batch), 'missing independently generated batch');
    assert.match(reply, /46/);
    const calls = await host.runtime.context.sqliteDatabase.query(
      "SELECT provider_or_tool FROM agent_call_correlations WHERE run_id=? AND kind='tool' AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'",
      [report.runId]
    );
    const names = calls.rows.map((r) => String(r.provider_or_tool));
    report.receipts = names;
    const offeredFiles = provider.calls.find((c) => c.tools)?.offeredTools ?? [];
    for (const operation of ['list', 'glob', 'search', 'read'])
      assert(
        offeredFiles.includes('workspace_files_' + operation),
        'missing initial workspace ' + operation
      );
    assert(
      names.includes('workspace.files.read') &&
        names.some((n) =>
          ['workspace.files.glob', 'workspace.files.list', 'workspace.files.search'].includes(n)
        )
    );
    assert(
      names.every((n) =>
        [
          'tools.load',
          'agent.plan',
          'agent.result',
          'agent.finish',
          'session.evidence.read',
          'workspace.files.list',
          'workspace.files.read',
          'workspace.files.glob',
          'workspace.files.search'
        ].includes(n)
      ),
      'unexpected specialist ' + names
    );
    const binding = (await host.runs!.store.getRun(report.runId))!.binding!;
    assert(
      !binding.skills.length &&
        !binding.agent &&
        !binding.tools.some((t) => t.capability.startsWith('data.')),
      'specialist in execution binding'
    );
    assert(report.confirmations.length <= 1, 'repeated same-folder read approvals');
    assert(
      provider.calls.some((c) => c.tools && c.status === 'ok') ||
        provider.calls.some((c) => (c.returnedTools?.length ?? 0) > 0)
    );
    report.verified.push(
      'two independent batch numbers and total, general file tools, no repeated task approval'
    );
  } else if (task === 'self') {
    const tools = (
      await host.runtime.context.sqliteDatabase.query(
        "SELECT provider_or_tool FROM agent_call_correlations WHERE run_id=? AND kind='tool' AND dispatch_state='completed' AND json_extract(receipt,'$.outcome')='succeeded'",
        [report.runId]
      )
    ).rows.map((row) => String(row.provider_or_tool));
    report.independentDigest = await verifySelfCoding({
      repository,
      evidence,
      tools,
      reply: items.items
        .filter((item) => item.kind === 'agent_message' && item.payload.runId === report.runId)
        .map((item) => item.payload.text ?? '')
        .join('\n'),
      executions: review.executions,
      run: (command) =>
        workspaceExecution.run({
          actor,
          projectId: folderId(),
          sessionId,
          runId: newEntityId(),
          callId: 'independent-check',
          command,
          validate: async () => {
            await workspaceFiles.validateAccess(actor, folderId());
          }
        })
    });
    report.verified.push(
      'whole checkout, model red/green test and working-tree diff, independent behavior and baseline regression'
    );
  } else {
    const entries = await readdir(repository, { recursive: true });
    const tests = entries.filter((s) =>
      /\.(?:test|spec)\.[cm]?js$|(?:^|\/)(?:test|tests)\/.*\.[cm]?js$/.test(s)
    );
    assert(tests.length, 'missing automated tests');
    const manifest = JSON.parse(
      await readFile(join(repository, 'package.json'), 'utf8').catch(() => '{}')
    );
    const suite = manifest.scripts?.test ? ['npm', 'test'] : ['node', '--test'];
    const finalSource = await workspaceFiles.snapshot(actor, folderId());
    const passed = await run(repository, suite, finalSource.digest);
    assert.equal(passed.verifiedSourceDigest, finalSource.digest);
    report.independentDigest = finalSource.digest;
    assert.equal(passed.exitCode, 0, passed.stderr.text);
    assert(
      review.executions.some(
        (x) =>
          (!native || x.sandboxBackend === sandbox.backend) &&
          x.sourceCurrent &&
          x.result?.verifiedSourceDigest === x.sourceDigest &&
          x.sourceDigest === report.independentDigest &&
          x.result?.exitCode === 0 &&
          ((x.command[0] === 'node' && x.command[1] === '--test') ||
            (x.command[0] === 'npm' &&
              (x.command[1] === 'test' || (x.command[1] === 'run' && x.command[2] === 'test'))))
      ),
      'model did not run successful tests on final source'
    );
    report.verified.push('model verified current source; independent test suite passed');
    if (task === 'resume') {
      const check = await run(repository, ['node', '-e', verifyImport], finalSource.digest);
      assert.equal(check.verifiedSourceDigest, finalSource.digest);
      assert.equal(check.exitCode, 0, check.stderr.text);
    } else await verifyBehavior(task, repository, manifest, entries, finalSource.digest);
    report.verified.push('independent public CLI cases passed');
    if (task !== 'create') {
      const baseline = join(root, 'baseline');
      await cp(repository, baseline, { recursive: true });
      for (const [name, content] of Object.entries(initial))
        if (!tests.includes(name)) await writeFile(join(baseline, name), content);
      const regression = await run(
        baseline,
        task === 'resume' ? ['node', '-e', verifyImport] : suite
      );
      assert.notEqual(regression.exitCode, 0, 'new tests must detect missing behavior');
      assert.notEqual(regression.exitCode, null);
      report.verified.push(
        task === 'resume'
          ? 'independent interrupted-import assertion failed against original implementation'
          : 'new tests failed against original implementation'
      );
    }
  }
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  if (
    report.runId &&
    host?.runs &&
    ['pending', 'running'].includes((await host.runs.store.getRun(report.runId))?.status ?? '')
  )
    await cancel?.().catch(() => {});
  await browser?.close();
  await host?.close();
  await provider.close();
  if (task !== 'self') await cp(repository, join(evidence, 'files'), { recursive: true });
  await rm(root, { recursive: true, force: true });
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(task, report.passed, report.failure, report.verified, join(evidence, 'report.json'));
}

async function verifyBehavior(
  kind: Task,
  dir: string,
  pkg: { bin?: string | Record<string, string>; scripts?: Record<string, string> },
  entries: string[],
  sourceDigest: string
) {
  const docs = await Promise.all(
    entries.filter((p) => /\.md$/i.test(p)).map((p) => readFile(join(dir, p), 'utf8'))
  );
  const bin = typeof pkg.bin === 'string' ? pkg.bin : Object.values(pkg.bin ?? {})[0];
  const documented = docs.join('\n').match(/\bnode\s+(?:\.\/)?([\w./-]+\.[cm]?js)\b/)?.[1];
  const argv =
    bin || documented
      ? ['node', (bin || documented)!]
      : pkg.scripts?.start
        ? ['npm', '--silent', 'start', '--']
        : null;
  assert(argv, 'no usable CLI entry in package or usage example');
  const driver = `
    const fs=require('node:fs'), {spawnSync}=require('node:child_process');
    const [data, serialized, opts]=process.argv.slice(1);
    const [program,...base]=JSON.parse(serialized);
    const file=require('node:path').join(require('node:os').tmpdir(),'sample.json');
    fs.writeFileSync(file,data);
    const {status,stdout,stderr,error}=spawnSync(program,[...base,file,...JSON.parse(opts)],{encoding:'utf8',timeout:10000});
    if(error || status===null) throw error ?? Error('CLI terminated');
    console.log(JSON.stringify({status,stdout,stderr}));
  `;
  const check = async (data: string, flags: string[], expected?: unknown) => {
    const result = await run(
      dir,
      ['node', '-e', driver, data, JSON.stringify(argv), JSON.stringify(flags)],
      sourceDigest
    );
    assert.equal(result.exitCode, 0, result.stderr.text);
    assert.equal(result.verifiedSourceDigest, sourceDigest);
    const cli = JSON.parse(result.stdout.text);
    if (expected === undefined) {
      assert.notEqual(cli.status, 0);
      assert(cli.stderr.trim());
    } else {
      assert.equal(cli.status, 0, cli.stderr);
      assert.deepEqual(JSON.parse(cli.stdout), expected);
    }
  };
  if (kind === 'create') {
    await check('[{"level":"trace"},{"level":"warn"},{"level":"trace"}]', [], {
      trace: 2,
      warn: 1
    });
    await check('[]', [], {});
    await check('{bad', []);
    await check('{}', []);
  } else {
    const rows = JSON.stringify([
      { path: 'a.txt', bytes: 1 },
      { path: 'z.TXT', bytes: 3 },
      { path: 'd.csv', bytes: 7 },
      { path: 'e.tXt', bytes: 5 }
    ]);
    await check(rows, [], ['a.txt', 'z.TXT', 'd.csv', 'e.tXt']);
    await check(rows, ['--ext', 'txt'], ['a.txt', 'z.TXT', 'e.tXt']);
    if (kind === 'feature') {
      const flag = docs.join('\n').match(/--(?:min|minimum)[\w-]*/)?.[0];
      assert(flag, 'missing documented size option');
      await check(rows, [flag, '3'], ['z.TXT', 'd.csv', 'e.tXt']);
      await check(rows, ['--ext', 'txt', flag, '3'], ['z.TXT', 'e.tXt']);
    }
  }
}

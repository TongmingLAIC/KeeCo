/** Actual installed macOS host, bundled API/UI and a real authorized model. */
import { desktopOwner } from './desktop-owner.mjs';
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolvePersonalDataRoot } from '@keeco/storage';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron, type ElectronApplication, type Page } from 'playwright';
import { openConnectedCodingModel } from './connected-coding-model.js';
import { verifyNewConversationPreparation } from './new-conversation-preparation-ui.js';

const args = process.argv.slice(2);
function option(name: string): string {
  const index = args.indexOf(name);
  assert(index >= 0 && args[index + 1] && !args[index + 1]!.startsWith('--'), `Missing ${name}`);
  return resolve(args[index + 1]!);
}
assert.equal(process.platform, 'darwin');
const app = option('--app');
const evidence = option('--evidence');
const root = await mkdtemp(join(tmpdir(), 'keeco-installed-conversation-'));
const data = join(root, 'data');
const memoryText =
  '我安排软件发布时先检查会话稳定性，再验证各端聊天和会议。未经真实运行验证的项目应保留待验状态，不能写成已经完成。';
const prompt =
  '请按我保存的发布偏好，给出明天上午最先做的三项发布检查，以及每项必须保留的一份证据。未实际验证的项目保留待验状态。不要修改记忆或创建文件。';
const report: Record<string, unknown> = {
  installed: true,
  realModel: true,
  isolated: true,
  passed: false,
  cleaned: false,
  checks: [],
  pageErrors: [],
  approvals: []
};
const checks = report.checks as string[];
const pageErrors = report.pageErrors as string[];
const approvals = report.approvals as string[];
let host: ElectronApplication | undefined;
let page: Page | undefined;
let backendPid: number | undefined;
let origin = '';
let provider: Awaited<ReturnType<typeof openConnectedCodingModel>> | undefined;
let sessionId: string | undefined;
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
async function until<T>(
  read: () => Promise<T | null | false>,
  label: string,
  timeout = 90_000
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== null && value !== false) return value;
    await pause(250);
  }
  throw new Error(`Timed out: ${label}`);
}
async function api<T>(path: string, body?: object, expected = 200): Promise<T> {
  assert(page);
  const response =
    body === undefined
      ? await page.context().request.get(origin + path)
      : await page.context().request.post(origin + path, { headers: { origin }, data: body });
  assert.equal(response.status(), expected, `${path}: HTTP ${response.status()}`);
  return response.json() as Promise<T>;
}
interface Detail {
  session: { id: string; mainRunId: string | null };
  liveRun: { runId: string; status: string } | null;
  inputs: { kind: string; status: string; text: string | null }[];
}
interface Item {
  id: string;
  payload?: { memory?: { callItemId: string } };
}
interface MemoryTrace {
  state: string;
  restricted: boolean;
  materials: { text: string; reason: string }[];
}
async function stop() {
  if (!host) return;
  const closing = host;
  host = undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      closing.close(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Installed host quit deadline')), 30_000);
      })
    ]);
  } catch (error) {
    closing.process().kill('SIGKILL');
    if (backendPid) {
      try {
        process.kill(backendPid, 'SIGTERM');
      } catch {
        /* Already exited. */
      }
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  await until(
    async () => {
      if (!backendPid) return true;
      try {
        process.kill(backendPid, 0);
        return false;
      } catch {
        return true;
      }
    },
    'bundled backend drained',
    25_000
  );
}
async function boot() {
  await rm(join(data, 'run/desktop-status.json'), { force: true });
  host = await _electron.launch({
    executablePath: join(app, 'Contents/MacOS/KeeCo'),
    args: [
      `--user-data-dir=${join(root, 'browser')}`,
      '--data-root',
      data,
      '--no-tray',
      '--acceptance'
    ],
    cwd: root,
    env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
    timeout: 90_000
  });
  page = await host.firstWindow();
  page.setDefaultTimeout(20_000);
  page.on('pageerror', (error) => pageErrors.push(error.message));
  const status = await until(async () => {
    const value = await readFile(join(data, 'run/desktop-status.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (value?.backend?.phase === 'failed')
      throw new Error(`installed_backend_${value.backend.lastError?.code}`);
    return value?.backend?.phase === 'ready' ? value : null;
  }, 'installed backend ready');
  assert.equal(status.app.packaged, true);
  assert.equal(status.vault.state, 'available');
  assert.equal(status.vault.backend, 'os-keychain');
  backendPid = status.backend.pid;
  origin = status.backend.origin;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const backendCommand = spawnSync('ps', ['-p', String(backendPid), '-o', 'command='], {
    encoding: 'utf8'
  }).stdout.trim();
  assert(
    backendCommand.includes(join(app, 'Contents/Resources')),
    'API must execute from the installed bundle'
  );
  report.installedHost = {
    version: status.app.version,
    packaged: true,
    vault: status.vault.backend,
    backendCommand
  };
  const config = await readFile(join(data, 'config.yaml'), 'utf8');
  assert(config.includes('cookieName: keeco_desktop_acceptance'));
  assert(config.includes(data));
  assert(config.includes('database: null'));
  assert(!config.includes('5173') && !config.includes('25676'), 'No development frontend');
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:/);
  const { identity } = await desktopOwner(page, origin, 'keeco_desktop_acceptance');
  const html = await page
    .context()
    .request.get(origin)
    .then((r) => r.text());
  assert(!html.includes('/@vite/client') && !html.includes('/src/main.tsx'));
  const asset = html.match(/src="(\/assets\/[^"']+\.js)"/)?.[1];
  assert(asset, 'Installed UI must serve built assets');
  assert.equal((await page.context().request.get(origin + asset)).status(), 200);
  await page.goto(origin + '/');
  const skip = page.getByRole('button', { name: '先看看工作台', exact: true });
  if (await skip.isVisible().catch(() => false)) await skip.click();
  return identity.ownerId;
}
async function recoverLostRenderer() {
  assert(host && page && backendPid);
  const draft = '明天发布前，请先整理会话恢复与会议验证需要保留的证据。';
  const input = page.locator('.sess-composer:visible textarea.agent-composer__input');
  await input.fill(draft);
  await page.waitForFunction(
    (text) =>
      Object.keys(localStorage).some(
        (key) => key.startsWith('keeco.session.draft.') && localStorage.getItem(key) === text
      ),
    draft
  );
  const window = await host.browserWindow(page);
  const originalPid = await window.evaluate((value) => value.webContents.getOSProcessId());
  assert(originalPid > 0 && originalPid !== backendPid && originalPid !== host.process().pid);
  const sameBackend = backendPid;
  process.kill(originalPid, 'SIGTERM');
  const restoredPid = await until(
    async () => {
      const current = await window.evaluate((value) => value.webContents.getOSProcessId());
      return current > 0 && current !== originalPid ? current : null;
    },
    'new renderer process after targeted loss',
    30_000
  );
  await until(
    async () => {
      try {
        const state = (await window.evaluate(
          async (value, expected) =>
            value.webContents.executeJavaScript(
              `({path:location.pathname,ready:document.readyState,inputs:Array.from(document.querySelectorAll('.sess-composer textarea.agent-composer__input')).map(el=>({visible:el.getClientRects().length>0,matches:el.value===${JSON.stringify(expected)}})),stored:Object.keys(localStorage).some(key=>key.startsWith('keeco.session.draft.')&&localStorage.getItem(key)===${JSON.stringify(expected)})})`
            ),
          draft
        )) as {
          path: string;
          ready: string;
          inputs: { visible: boolean; matches: boolean }[];
          stored: boolean;
        };
        report.rendererRestorationObservation = state;
        return state.inputs.some((input) => input.visible && input.matches);
      } catch {
        return false;
      }
    },
    'persisted unsent draft restored',
    30_000
  );
  const status = JSON.parse(await readFile(join(data, 'run/desktop-status.json'), 'utf8'));
  assert.equal(status.backend.pid, sameBackend);
  const database = new DatabaseSync(resolvePersonalDataRoot(data).databaseFile, { readOnly: true });
  try {
    assert.equal(database.prepare('SELECT count(*) AS n FROM session_inputs').get()!.n, 0);
    assert.equal(database.prepare('SELECT count(*) AS n FROM agent_runs').get()!.n, 0);
  } finally {
    database.close();
  }
  report.rendererRecovery = {
    mechanism: 'targeted renderer SIGTERM (killed), not a clean-exit reproduction',
    originalPid,
    restoredPid,
    backendUnchanged: true,
    draftRestored: true,
    inputs: 0,
    runs: 0
  };
  const restoredImage = await window.evaluate(async (value) =>
    (await value.webContents.capturePage()).toPNG().toString('base64')
  );
  await writeFile(
    join(evidence, 'renderer-restored-unsent-draft.png'),
    Buffer.from(restoredImage, 'base64')
  );
  // Playwright keeps the crashed Page unusable even after Electron reloads it.
  // Reopen the same persisted profile to resume normal driver interactions.
  const restoredPath = new URL(await window.evaluate((value) => value.webContents.getURL()))
    .pathname;
  await stop();
  await boot();
  await page!.goto(origin + restoredPath);
  await page!.locator('.sess-composer:visible textarea.agent-composer__input').fill('');
}

async function firstUseWithoutModel(label: string) {
  await page!.goto(origin + '/session');
  await page!.locator('.sess-composer:visible textarea.agent-composer__input').waitFor();
  const database = new DatabaseSync(resolvePersonalDataRoot(data).databaseFile, { readOnly: true });
  try {
    assert.equal(database.prepare('SELECT count(*) AS n FROM session_inputs').get()!.n, 0);
    assert.equal(database.prepare('SELECT count(*) AS n FROM agent_runs').get()!.n, 0);
  } finally {
    database.close();
  }
  await page!.screenshot({ path: join(evidence, `${label}.png`), fullPage: true });
}

async function terminal(runId: string) {
  await until(
    async () => {
      const detail = await api<Detail>(`/api/v1/sessions/${sessionId}?pendingOnly=true`);
      const run = await api<{ run: { status: string } }>(`/api/v1/runs/${runId}`);
      if (['failed', 'canceled'].includes(run.run.status))
        throw new Error(`task_${run.run.status}`);
      return (
        run.run.status === 'succeeded' &&
        detail.liveRun === null &&
        !detail.inputs.some(
          (input) =>
            ['advance', 'queue'].includes(input.kind) &&
            ['accepted', 'attached', 'queued'].includes(input.status)
        )
      );
    },
    'authoritative terminal',
    90_000
  );
  assert(page);
  await page.locator('.sess-composer:visible .agent-home-send[aria-label="发送"]').waitFor();
  await until(
    async () =>
      (await page!
        .locator('.sess-header-actions:visible')
        .getByRole('button', { name: '停止', exact: true })
        .count()) === 0,
    'visible terminal'
  );
}
try {
  await mkdir(evidence, { recursive: true });
  report.appAsarSha256 = createHash('sha256')
    .update(await readFile(join(app, 'Contents/Resources/app.asar')))
    .digest('hex');
  if (args.includes('--package-proof')) {
    const proofPath = option('--package-proof');
    const proofBytes = await readFile(proofPath);
    const proof = JSON.parse(proofBytes.toString()) as {
      client: {
        files: number;
        sha256: string;
        entries: { path: string; bytes: number; sha256: string }[];
      };
    };
    assert.equal(proof.client.entries.length, proof.client.files);
    for (const entry of proof.client.entries) {
      assert(entry.path.startsWith('dist/client/') && !entry.path.split('/').includes('..'));
      const bytes = await readFile(join(app, 'Contents/Resources', entry.path));
      assert.equal(bytes.length, entry.bytes, `Installed client size: ${entry.path}`);
      assert.equal(
        createHash('sha256').update(bytes).digest('hex'),
        entry.sha256,
        `Installed client digest: ${entry.path}`
      );
    }
    report.packageProof = {
      path: proofPath,
      sha256: createHash('sha256').update(proofBytes).digest('hex'),
      clientSha256: proof.client.sha256,
      clientFilesVerified: proof.client.files
    };
  }
  const ownerId = await boot();
  checks.push('installed_executable_bundled_api_static_ui_os_keychain');
  if (args.includes('--preparation-only')) {
    report.realModel = false;
    await page!.goto(origin + '/settings');
    const skip = page!.getByRole('button', { name: '先看看工作台', exact: true });
    if (await skip.isVisible()) await skip.click();
    await page!.getByRole('heading', { name: '常规', exact: true }).waitFor();
    report.preparation = await verifyNewConversationPreparation(page!, origin, ownerId, evidence);
    const database = new DatabaseSync(resolvePersonalDataRoot(data).databaseFile, {
      readOnly: true
    });
    try {
      assert.equal(database.prepare('SELECT count(*) AS n FROM session_inputs').get()!.n, 0);
      assert.equal(database.prepare('SELECT count(*) AS n FROM agent_runs').get()!.n, 0);
    } finally {
      database.close();
    }
    checks.push('new_conversation_preparation_wide_narrow_real_attachment_owner_zero_submission');
  } else {
    if (!args.includes('--conversation-only')) {
      await firstUseWithoutModel('first-use-no-model');
      await stop();
      assert.equal(await boot(), ownerId);
      await firstUseWithoutModel('reopened-without-model');
      await recoverLostRenderer();
      checks.push(
        'targeted_renderer_loss_recovers_unsent_draft_without_backend_restart_or_submission'
      );
      checks.push('first_use_and_restart_without_model_no_greeting_event_input_or_run');
    } else {
      report.preflightRepeated = false;
      report.preflightEvidence = 'installed-conversation-final-native-observer/report.json';
    }
    await page!.goto(origin + '/settings');
    await page!.getByRole('heading', { name: '常规', exact: true }).waitFor();
    provider = await openConnectedCodingModel(acceptancePath(), 'sophnet/DeepSeek-V4-Flash');
    report.model = provider.model.name;
    report.calls = provider.calls;
    const supplied = await api<{ data: { id: string } }>(
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'installed-acceptance',
        name: '安装版隔离验收',
        baseUrl: provider.baseUrl,
        apiKey: provider.apiKey
      },
      201
    );
    const model = (
      await api<{ data: { id: string } }>(
        '/api/v1/models?scope=own',
        {
          providerId: supplied.data.id,
          modelId: 'installed-acceptance',
          upstreamModelId: 'installed-acceptance',
          name: provider.model.name,
          protocol: 'openai.chat'
        },
        201
      )
    ).data;
    await api(`/api/v1/models/update?scope=own&id=${model.id}`, {
      contextLength: provider.model.contextLength,
      maxOutputTokens: 4096,
      protocolCapabilities: {
        'openai.chat': {
          parameterProfile: {
            revision: 'installed-acceptance-v1',
            controls: [],
            assistantReasoning:
              provider.model.reasoningReplayProtocol === 'assistant-reasoning-v1'
                ? 'replay'
                : 'omit'
          }
        }
      }
    });
    await api('/api/self/v1/models/default', { defaultModelId: model.id });
    const scopes = await api<{ scopes: { kind: string; id: string }[] }>('/api/v1/memory/scopes');
    const personal = scopes.scopes.find((scope) => scope.kind === 'personal');
    assert(personal);
    await api('/api/v1/memory/document', {
      scope: { kind: personal.kind, id: personal.id },
      commandId: 'installed-memory-preference',
      expectedRevision: 0,
      memory: { text: memoryText },
      enabled: true,
      private: true
    });
    await page!.reload();
    await page!
      .getByRole('navigation', { name: '主导航', exact: true })
      .getByRole('link', { name: '会话', exact: true })
      .click();
    await page!
      .getByRole('link', { name: '新会话', exact: true })
      .filter({ visible: true })
      .click();
    const input = page!.locator('textarea.agent-composer__input:visible').first();
    // The separate preparation pass proves that editing is blocked while
    // restoring. This real submission starts after the shared ready focus.
    await page!.waitForFunction(() => {
      const active = document.activeElement;
      return (
        active instanceof HTMLTextAreaElement &&
        active.matches('textarea.agent-composer__input') &&
        active.getClientRects().length > 0
      );
    });
    assert.equal(await input.isEditable(), true);
    await page!.getByRole('button', { name: '选择执行权限' }).click();
    await page!.getByRole('menuitemradio', { name: /始终询问/ }).click();
    await input.fill(prompt);
    assert.equal(await input.inputValue(), prompt);
    await page!.locator('.agent-home-send:visible').click();
    await page!.waitForURL(/\/session\/[0-9a-f-]+/, { timeout: 30_000 });
    sessionId = new URL(page!.url()).pathname.split('/').pop()!;
    report.sessionId = sessionId;
    let runId: string | undefined;
    const seen = new Set<string>();
    await until(
      async () => {
        const detail = await api<Detail>(`/api/v1/sessions/${sessionId}`);
        assert.equal(
          detail.inputs.filter((input) => input.text === prompt).length,
          1,
          'Visible composer must submit exactly once to the same session'
        );
        runId = detail.session.mainRunId ?? runId;
        if (runId) {
          const pending = await api<{
            approvals: {
              actionable: boolean;
              capabilityId: string;
              arguments: object;
              callId: string;
            }[];
          }>(`/api/v1/runs/${runId}/approvals`);
          for (const approval of pending.approvals.filter(
            (item) => item.actionable && !seen.has(item.callId)
          )) {
            assert.equal(
              approval.capabilityId,
              'memory.read',
              'No unrequested external capability may be approved'
            );
            assert.deepEqual(approval.arguments, {});
            const allow = page!
              .getByRole('button', { name: '仅本次允许', exact: true })
              .filter({ visible: true });
            await allow.waitFor();
            await page!.screenshot({
              path: join(evidence, 'single-use-approval.png'),
              fullPage: true
            });
            await allow.click();
            seen.add(approval.callId);
            approvals.push(approval.callId);
          }
          const run = await api<{ run: { status: string } }>(`/api/v1/runs/${runId}`);
          assert(!['failed', 'canceled'].includes(run.run.status), `Task ended ${run.run.status}`);
          return run.run.status === 'succeeded';
        }
        return false;
      },
      'real model response',
      240_000
    );
    assert(runId);
    report.singleUseApprovalObserved = approvals.length > 0;
    report.runId = runId;
    await terminal(runId);
    const items = await api<{ items: Item[] }>(`/api/v1/sessions/${sessionId}/items?limit=200`);
    const memoryItem = items.items.find((item) => item.payload?.memory?.callItemId);
    assert(memoryItem, 'The actual model input must project memory.used');
    const tracePath = `/api/v1/sessions/${sessionId}/memory-calls/${encodeURIComponent(memoryItem.payload!.memory!.callItemId)}`;
    const trace = await api<MemoryTrace>(tracePath);
    assert.equal(trace.state, 'entered');
    assert(
      trace.materials.some(
        (material) => material.reason === 'selected' && material.text === memoryText
      )
    );
    assert.equal((await fetch(origin + tracePath)).status, 401);
    const process = page!.locator('.sess-process-toggle:visible').first();
    if ((await process.count()) && (await process.getAttribute('aria-expanded')) === 'false')
      await process.click();
    const memoryEvent = page!.locator('.sess-memory-event:visible').first();
    await memoryEvent.locator('summary').click();
    await memoryEvent.getByText(memoryText, { exact: true }).waitFor();
    assert.equal(await page!.getByRole('button', { name: '使用的记忆', exact: true }).count(), 0);
    await page!.screenshot({ path: join(evidence, 'memory-trace.png'), fullPage: true });
    await memoryEvent.locator('summary').click();
    const answer = () =>
      page!.locator('.sess-message[data-role="agent"] > .sess-message-bubble:visible').last();
    const delivered = (await answer().innerText()).trim();
    assert(delivered, 'The submitted task has a visible answer');
    checks.push('visible_composer_real_model_memory_trace_and_answer');
    await page!.screenshot({ path: join(evidence, 'completed.png'), fullPage: true });
    const callsBeforeRestart = provider.calls.length;
    await stop();
    assert.equal(await boot(), ownerId);
    await page!.goto(origin + `/session/${sessionId}`);
    await terminal(runId);
    const restored = await api<MemoryTrace>(tracePath);
    assert(restored.materials.some((material) => material.text === memoryText));
    assert.equal((await answer().innerText()).trim(), delivered);
    assert.equal(
      provider.calls.length,
      callsBeforeRestart,
      'Restart must not run the completed model again'
    );
    await page!.screenshot({ path: join(evidence, 'reopened.png'), fullPage: true });
    checks.push('installed_restart_same_account_history_trace_no_duplicate_model');
  }
  assert.deepEqual(pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = error instanceof Error ? error.message : String(error);
  await page?.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  try {
    await stop();
  } catch (error) {
    report.shutdownFailure = String(error);
    process.exitCode = 1;
  }
  await provider?.close();
  await rm(root, { recursive: true, force: true });
  const service = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)} Safe Storage`;
  const cleanup = spawnSync('security', ['delete-generic-password', '-s', service], {
    encoding: 'utf8'
  });
  report.keychainCleaned = cleanup.status === 0 || cleanup.status === 44;
  report.cleaned = report.keychainCleaned === true && !report.shutdownFailure;
  if (!report.cleaned) process.exitCode = 1;
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(
    JSON.stringify({
      evidence,
      passed: report.passed,
      cleaned: report.cleaned,
      failure: report.failure ?? null
    })
  );
}

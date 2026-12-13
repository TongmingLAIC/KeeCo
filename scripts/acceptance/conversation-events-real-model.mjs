/** Real configured model, real tools and UI actions in an isolated personal host.
 * Run with Node 24: node --import tsx scripts/acceptance/conversation-events-real-model.mjs
 * --connected-data-root <authorized-host-root> --model <configured-model-id>
 * Injects reported HTTP refusals after saving a document. Optional --delivery-failures
 * also injects pre-commit transport errors after restart, without replacing the model.
 */
/* global document, innerWidth, Node -- Playwright browser evaluation. */
import assert from 'node:assert/strict';
import { injectConversationDeliveryFaults } from './conversation-delivery-faults.mjs';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { unzipSync, strFromU8 } from 'fflate';
import { configSchema } from '@keeco/config';
import { sessionModelMessageItemId } from '@keeco/execution-plane';
import '../../packages/plugins/src/modules/office/service/src/node-platform.ts';
import { startPersonalLocal } from '../../apps/api/src/local-entry.ts';
import { allocateLoopbackPort } from '../../apps/desktop/src/config-bootstrap.ts';
import { openConnectedCodingModel } from './connected-coding-model.ts';
import { localRunLedger } from '../../apps/api/src/local-run-ledger.ts';

const { values } = parseArgs({
  options: {
    'connected-data-root': { type: 'string' },
    model: { type: 'string' },
    'delivery-failures': { type: 'string', default: '0' },
    evidence: { type: 'string', default: '.local/conversation-events-real' }
  }
});
assert(values['connected-data-root'], 'Pass --connected-data-root explicitly');
assert(values.model, 'Pass the existing configured --model explicitly');
const deliveryFailureCount = Number(values['delivery-failures']);
assert(
  Number.isInteger(deliveryFailureCount) && deliveryFailureCount >= 0 && deliveryFailureCount <= 20,
  'Delivery fault count must be 0..20'
);
const deliveryFaults = injectConversationDeliveryFaults(deliveryFailureCount);
const evidence = resolve(values.evidence);
await mkdir(evidence, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'keeco-conversation-events-'));
const port = await allocateLoopbackPort();
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32);
const config = configSchema.parse({
  server: { port },
  personal: {
    dataRoot: join(root, 'data'),
    externalAgents: {
      codex: null,
      claudeCode: null,
      opencode: null,
      zcode: null,
      workbuddy: null
    }
  },
  artifacts: { directory: join(root, 'attachments') },
  identity: { mode: 'local-default', localOrigin: origin, cookieName: 'conversation_events_real' },
  logging: { level: 'warn' }
});
const options = {
  admissionRuns: true,
  staticRoot: resolve('dist/client'),
  hostKey: {
    id: 'conversation-events-real',
    state: async () => 'available',
    current: async () => ({ keyId: 'isolated', key }),
    historical: async () => null,
    close: async () => {}
  }
};
const report = {
  passed: false,
  realModel: true,
  isolated: true,
  pageErrors: [],
  checks: [],
  approvals: 0,
  questions: [],
  runs: [],
  injectedRefusals: 0,
  recovered: false
};
let host, provider, browser, page, sessionId;
let injectFailure = true;
const snapshots = async () =>
  (
    await host.runtime.context.sqliteDatabase.query(
      'SELECT document_id,version,content_digest FROM document_sync_heads WHERE version>=1'
    )
  ).rows;
const save = async () => writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
try {
  provider = await openConnectedCodingModel(values['connected-data-root'], values.model, {
    requireContextLength: false,
    maxOutputTokens: 8192,
    refuseRequest: async (hasTools) => {
      if (!host || !hasTools || !injectFailure) return false;
      const saved = await snapshots();
      if (!saved.length) return false;
      report.savedBeforeFailure ??= saved;
      report.injectedRefusals++;
      return true;
    }
  });
  report.model = provider.model.name;
  host = await startPersonalLocal(config, options);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const login = await host.owners.bootstrap({
    ip: null,
    userAgent: 'isolated-conversation-events'
  });
  await context.addCookies([{ name: 'conversation_events_real', value: login.token, url: origin }]);
  const api = async (path, body) => {
    const response = await context.request.fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin },
      ...(body === undefined ? {} : { data: body })
    });
    try {
      if (!response.ok())
        throw new Error(
          `HTTP ${response.status()} ${path}: ${(await response.text()).slice(0, 400)}`
        );
      return await response.json();
    } finally {
      // Playwright retains API response bodies until explicitly released.
      // Polling a durable window must not accumulate every historical response.
      await response.dispose();
    }
  };
  const supplied = (
    await api('/api/v1/model-providers?scope=own', {
      providerKey: 'conversation-events',
      name: '真实 Conversation 验收',
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey
    })
  ).data;
  const model = (
    await api('/api/v1/models?scope=own', {
      providerId: supplied.id,
      modelId: 'conversation-events',
      upstreamModelId: 'conversation-events',
      name: provider.model.name,
      protocol: 'openai.chat'
    })
  ).data;
  await api(`/api/v1/models/update?scope=own&id=${model.id}`, {
    contextLength: provider.model.contextLength,
    maxOutputTokens: 8192,
    protocolCapabilities: {
      'openai.chat': {
        parameterProfile: {
          revision: 'conversation-events-v1',
          controls: [],
          assistantReasoning:
            provider.model.reasoningReplayProtocol === 'assistant-reasoning-v1' ? 'replay' : 'omit'
        }
      }
    }
  });
  await api('/api/self/v1/models/default', { defaultModelId: model.id });
  const preferences = await api('/api/v1/account/decision-preferences');
  await api('/api/v1/account/decision-preferences', {
    completion: 'automatic',
    recovery: 'automatic',
    revision: preferences.revision
  });
  page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  process.once('SIGTERM', () => {
    void browser.close();
  });
  await page.addLocatorHandler(
    page.getByRole('dialog').filter({ hasText: '欢迎使用 KeeCo' }),
    async (dialog) => {
      await dialog.getByRole('button', { name: /close|关闭/i }).click();
    }
  );
  await page.goto(origin);
  await page
    .getByRole('textbox', { name: '消息输入', exact: true })
    .fill(
      '先调用 data.ingest 检查当前聊天的附件，无附件则记录这一事实并继续，不要因此中止。接着必须调用 office.use 的 capabilities 操作（arguments 为 {}）了解文档能力。然后请制作一份可下载的 Word 文档《Conversation 链路验收》。先用 agent.plan 建立三个阶段的执行计划：确认语言、编写并核对、导出交付；执行中及时更新状态。然后必须通过 session.question 询问我正文使用中文还是英文，阻塞等待回答，不要自行选择。收到回答后创建一份 DOCX，优先使用 office.create、office.inspect、office.export 直接工具完成文档操作。内容只使用以下三节原文，不额外编造执行事实：计划与问答：建议先明确任务步骤，遇到不确定的信息向用户提问，再根据回答继续。失败恢复：建议保存已完成的成果，发生中断后检查持久记录，在原成果上继续剩余工作。交付核验：建议核对正文与用户要求，确认文件可读取后提供下载。写入后 inspect 核对内容，再 export 为可下载的 DOCX，最后将计划标记完成并回复。若中途发生连接故障，继续时检查已保存的同一份文档，保留内容，不要重新创建。'
    );
  const submitted = page.waitForResponse(
    (response) =>
      response.url().includes('/api/v1/session-inputs') && response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: '发送', exact: true }).click();
  sessionId = (await (await submitted).json()).sessionId;
  assert(sessionId);
  const scope = { tenantId: (await api('/api/v1/me')).scope.tenantId };
  const seenRuns = new Set();
  let finalRun;
  const deliveryBackoffBudget = Array.from({ length: deliveryFailureCount }, (_, index) =>
    Math.min(60_000, 1000 * 2 ** Math.min(index, 6))
  ).reduce((total, delay) => total + delay, 0);
  const deadline = Date.now() + 12 * 60_000 + deliveryBackoffBudget;
  while (Date.now() < deadline) {
    const detail = await api(`/api/v1/sessions/${sessionId}`);
    const runId = detail.session.mainRunId;
    if (runId) seenRuns.add(runId);
    const window = await api(`/api/v1/sessions/${sessionId}/items?conversation=1&limit=200`);
    report.progress = {
      runId,
      events: window.conversationEvents.length,
      lastEvent: window.conversationEvents.at(-1)?.type,
      modelCalls: provider.calls.length
    };
    const rejected = window.items.find(
      (item) => item.kind === 'user_message' && item.payload?.rejected
    );
    assert(!rejected, `Conversation input rejected: ${rejected?.payload?.reason ?? 'unknown'}`);
    report.injectedDeliveryFailures = deliveryFaults.count;
    if (deliveryFailureCount >= 5 && deliveryFaults.count === 5 && !report.restartedDuringBackoff) {
      await page.getByText('服务暂时不可用，消息已保留，正在等待重试。', { exact: true }).waitFor();
      await page.screenshot({ path: join(evidence, 'retry-before-restart.png') });
      await host.close();
      host = await startPersonalLocal(config, options);
      await page.reload();
      await page.getByText('服务暂时不可用，消息已保留，正在等待重试。', { exact: true }).waitFor();
      await page.screenshot({ path: join(evidence, 'retry-after-restart.png') });
      report.restartedDuringBackoff = true;
    }
    const plans = window.items.filter((item) => item.kind === 'plan');
    if (plans.length && !report.planCaptured) {
      const plan = page.getByRole('region', { name: '计划', exact: true }).first();
      if (await plan.isVisible()) {
        await plan.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(evidence, '01-plan.png') });
        report.planCaptured = true;
      }
    }
    const question = page
      .locator('[data-question-key]')
      .filter({ has: page.getByRole('button', { name: '回答', exact: true }) })
      .first();
    if (await question.isVisible()) {
      await question.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(evidence, '02-question.png') });
      const chinese = question.getByRole('radio', { name: /^中文/ });
      if (await chinese.count()) await chinese.click();
      else await question.getByRole('textbox').fill('使用中文。');
      await question.getByRole('button', { name: '回答', exact: true }).click();
      report.questions.push('中文');
      await page.locator('[data-question-composer]').waitFor({ state: 'hidden' });
      await page.locator('[data-question-reply]').last().scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(evidence, '03-answered.png') });
    }
    const approval = page
      .locator('.sess-dock[data-presentation="inline"]')

      .first();
    if (await approval.isVisible()) {
      await approval.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(evidence, `approval-${report.approvals}.png`) });
      const allow = approval.getByRole('button', { name: /^(允许本任务|仅本次允许)$/ }).last();
      if ((await allow.count()) && (await allow.isEnabled())) {
        await allow.click();
        report.approvals++;
      }
    }
    const run = runId ? await host.runs.store.getRun(runId) : undefined;
    if (run?.status === 'succeeded' && !report.recovered && !report.questions.length) {
      const text = await page.locator('body').innerText();
      assert(
        !text.includes('DSML'),
        'Configured provider returned tool protocol as reply text instead of executing the required Conversation'
      );
    }
    if (run?.status === 'failed' && (!report.recovered || runId !== report.failedRunId)) {
      assert(report.injectedRefusals > 0 && !report.recovered, JSON.stringify(run.failure));
      report.failedRunId = runId;
      report.failure = run.failure;
      await page.locator('.sess-turn[data-running="true"]').waitFor({ state: 'hidden' });
      assert.equal(await page.getByText('这次回复未完成', { exact: true }).count(), 0);
      assert.equal(await page.getByText('你可以直接说「继续」', { exact: false }).count(), 0);
      await page.screenshot({ path: join(evidence, '04-failed.png') });
      injectFailure = false;
      deliveryFaults.arm();
      await host.close();
      host = await startPersonalLocal(config, options);
      await page.reload();
      const composer = page.getByRole('textbox', { name: '消息输入', exact: true });
      await composer.waitFor();
      assert.equal(await page.getByRole('button', { name: '继续此任务', exact: true }).count(), 0);
      assert.deepEqual(await snapshots(), report.savedBeforeFailure);
      await page.screenshot({ path: join(evidence, '05-restart-recovery.png') });
      // A new explicit user message exercises retained history. Failure itself
      // must not submit an invented continuation or expose a recovery action.
      await composer.fill(
        '请核对刚才保存的《Conversation 链路验收》文档并导出下载，保留现有内容，不重新创建。'
      );
      const recoverySubmission = page.waitForResponse(
        (response) =>
          response.url().includes('/api/v1/session-inputs') &&
          response.request().method() === 'POST'
      );
      await page.getByRole('button', { name: '发送', exact: true }).click();
      report.recoveryInputId = (await (await recoverySubmission).json()).inputId;
      assert(report.recoveryInputId, 'Recovery submission must retain its server-issued input ID');
      report.recovered = true;
      report.checks.push('saved_document_survives_failed_run_and_host_restart');
      // Wait for the user's new input to replace the failed main run.
      await page.waitForTimeout(1500);
    }
    if (run?.status === 'succeeded' && report.recovered && runId !== report.failedRunId) {
      finalRun = run;
      break;
    }
    if (!report.lastCapture || Date.now() - report.lastCapture > 10000) {
      report.lastCapture = Date.now();
      await page.screenshot({ path: join(evidence, 'live.png') });
      await writeFile(join(evidence, 'live-text.txt'), await page.locator('body').innerText());
    }
    await save();
    await page.waitForTimeout(500);
  }
  assert(finalRun, 'Conversation did not reach completion after recovery');
  assert(report.questions.length > 0, 'Real blocking question must be answered in Chat');
  assert(report.approvals > 0, 'Actual tool approval must be exercised');
  assert(report.injectedRefusals > 0 && report.recovered);
  await page.waitForTimeout(1000);
  const window = await api(`/api/v1/sessions/${sessionId}/items?conversation=1&limit=200`);
  const events = window.conversationEvents;
  const durable = (
    await host.runtime.context.personalLocalSessions.store.listEvents(scope, sessionId, {
      limit: 10000
    })
  ).events;
  await writeFile(join(evidence, 'events.json'), JSON.stringify(durable, null, 2));
  for (const answer of durable.filter(
    (event) => event.type === 'input.accepted' && event.payload?.origin === 'question-answer'
  )) {
    const delivered = events.find(
      (event) => event.itemId === answer.itemId && event.type === 'input.delivered'
    );
    assert.equal(
      delivered?.process.role,
      'control',
      'Question continuation must retain its internal role'
    );
    assert.equal(
      delivered.process.visibility,
      'trajectory',
      'Question continuation must not duplicate the human reply'
    );
  }
  for (const event of events) {
    const original = durable.find((row) => row.eventId === event.eventId);
    assert(original);
    assert.equal(String(original.seq), event.seq);
  }
  const ledger = localRunLedger(host.runtime.context.sqliteDatabase);
  const calls = [];
  for (const runId of seenRuns) {
    const run = await host.runs.store.getRun(runId);
    report.runs.push({ runId, status: run.status });
    calls.push(...(await ledger.loadCorrelations(runId)));
  }
  assert(
    calls.some(
      (call) => call.providerOrTool === 'data.ingest' && call.receipt?.outcome === 'succeeded'
    ),
    'Must include an original Data receipt before restart'
  );
  assert(
    calls.some(
      (call) =>
        call.providerOrTool === 'office.use' &&
        call.intent?.arguments?.operation === 'capabilities' &&
        call.receipt?.outcome === 'succeeded'
    ),
    'Must include Office capability discovery before recovery'
  );
  await writeFile(join(evidence, 'tool-calls.json'), JSON.stringify(calls, null, 2));
  for (const type of [
    'plan.updated',
    'question.asked',
    'question.answered',
    'artifact.available',
    'run.settled'
  ])
    assert(
      events.some((event) => event.type === type),
      `Missing durable ${type}`
    );
  assert(
    window.items.some((item) => item.kind === 'plan' && item.process?.status === 'succeeded'),
    'A real plan must finish'
  );
  assert(await page.locator('[data-question-reply]').count());
  const attachmentIds = new Set();
  const visit = (value) => {
    if (typeof value === 'string') {
      try {
        visit(JSON.parse(value));
      } catch {
        /* text */
      }
    } else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object')
      for (const [key, child] of Object.entries(value)) {
        if (key === 'attachmentId' && typeof child === 'string') attachmentIds.add(child);
        else visit(child);
      }
  };
  for (const call of calls.filter(
    (call) =>
      (call.providerOrTool === 'office.export' ||
        (call.providerOrTool === 'office.use' && call.intent?.arguments?.operation === 'export')) &&
      call.receipt?.outcome === 'succeeded'
  ))
    visit(call.receipt.result);
  assert(attachmentIds.size > 0, 'Real export receipt must identify an attachment');
  const attachmentId = [...attachmentIds].at(-1);
  const path =
    '/api/self/v1/agent-attachments/download?attachmentId=' + encodeURIComponent(attachmentId);
  const download = await context.request.get(origin + path);
  assert.equal(download.status(), 200);
  assert.equal((await fetch(origin + path)).status, 401);
  const bytes = await download.body();
  const xml = strFromU8(unzipSync(bytes)['word/document.xml']);
  for (const title of ['计划与问答', '失败恢复', '交付核验'])
    assert(xml.includes(title), `Missing actual DOCX content: ${title}`);
  await writeFile(join(evidence, 'Conversation链路验收.docx'), bytes);
  const saved = await snapshots();
  assert.equal(saved.length, 1, 'Recovery must reuse the one existing document');
  assert.equal(saved[0].document_id, report.savedBeforeFailure[0].document_id);
  report.checks.push(
    'plan_question_failure_recovery_artifact_use_persisted_events',
    'authorized_DOCX_download_content_and_anonymous_denial',
    'recovery_reuses_original_document'
  );
  await page.screenshot({ path: join(evidence, '06-completed.png') });
  for (const button of await page.locator('[data-turn-process][aria-expanded="false"]').all())
    await button.click();
  for (const button of await page.getByRole('button', { name: /操作组/ }).all()) {
    if ((await button.getAttribute('aria-expanded')) === 'false') await button.click();
  }
  await page.screenshot({ path: join(evidence, '07-expanded.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.screenshot({ path: join(evidence, '08-mobile.png') });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const file = page.locator('.sess-file-card-actions .sess-file-card').last();
  await file.waitFor();
  await file.scrollIntoViewIfNeeded();
  await file.click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: join(evidence, '09-delivered-document.png') });
  await writeFile(join(evidence, 'visible-text.txt'), await page.locator('body').innerText());
  assert.equal(report.pageErrors.length, 0);
  const beforeQuestion = calls.find(
    (call) =>
      call.kind === 'model' &&
      call.receipt?.result?.text?.trim() &&
      call.receipt.result.toolCalls?.some((tool) => tool.name === 'session.question')
  );
  if (beforeQuestion) {
    const itemId = sessionModelMessageItemId(beforeQuestion.runId, beforeQuestion.callId);
    assert(
      await page.locator('[data-process-item-id], [data-item-id]').evaluateAll((nodes, id) => {
        const message = nodes.find(
          (node) =>
            node.getAttribute('data-process-item-id') === id ||
            node.getAttribute('data-item-id') === id
        );
        const question = document.querySelector('[data-question-reply]');
        return (
          !!message &&
          !!question &&
          !!(message.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING)
        );
      }, itemId),
      'Earlier question prose must retain its position before the question after recovery'
    );
    report.checks.push('question_prose_keeps_causal_position_after_continuation');
  }
  assert.equal(deliveryFaults.count, deliveryFailureCount);
  if (deliveryFailureCount > 0) {
    const inputItemId = `input:${report.recoveryInputId}`;
    assert.equal(
      durable.filter(
        (event) => event.itemId === inputItemId && event.type === 'input.delivery_deferred'
      ).length,
      deliveryFailureCount
    );
    assert(
      durable.some((event) => event.itemId === inputItemId && event.type === 'input.delivered'),
      'The recovered mainline input must have a durable delivery receipt'
    );
    assert(
      !durable.some((event) => event.itemId === inputItemId && event.type === 'input.rejected')
    );
    assert.equal(window.items.filter((item) => item.itemId === inputItemId).length, 1);
    assert.equal(
      await page.getByText('服务暂时不可用，消息已保留，正在等待重试。', { exact: true }).count(),
      0
    );
  }
  if (deliveryFailureCount >= 5) {
    assert.equal(report.restartedDuringBackoff, true);
    report.checks.push('original_input_survives_repeated_delivery_failures_and_backoff_restart');
  }
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  report.errorStack = error instanceof Error ? error.stack : undefined;
  if (host) {
    report.reviewRecords = (
      await host.runtime.context.sqliteDatabase
        .query('SELECT state,result FROM office_publication_reviews')
        .catch(() => ({ rows: [] }))
    ).rows;
  }
  if (page) {
    await page.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {});
    await writeFile(
      join(evidence, 'failure-text.txt'),
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    ).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  report.modelCalls = provider?.calls;
  await browser?.close();
  await host?.close();
  deliveryFaults.restore();
  await provider?.close();
  try {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    report.cleaned = true;
  } catch (error) {
    report.cleanupError = error instanceof Error ? error.message : String(error);
    process.exitCode = 1;
  }
  await save();
  console.log(
    JSON.stringify({
      passed: report.passed,
      error: report.error,
      approvals: report.approvals,
      questions: report.questions.length,
      recovered: report.recovered,
      modelCalls: provider?.calls.length
    })
  );
}

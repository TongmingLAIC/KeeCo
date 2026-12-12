/** Real shared composer -> isolated host -> deterministic HTTP model protocol. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const upstream = process.env.KEECO_ACCEPTANCE_UI_UPSTREAM ?? 'http://127.0.0.1:5173';
const root = await mkdtemp(join(tmpdir(), 'keeco-goal-launch-'));
const evidence = resolve('.local/session-goal-launch-acceptance');
await mkdir(evidence, { recursive: true });
const report = {
  isolated: true,
  realModel: false,
  modelProtocol: 'deterministic local HTTP fixture',
  checks: [],
  rounds: [],
  goals: {},
  passed: false,
  cleaned: false
};
// The scripted model reads the objective from the input of its own round, so
// every round answers differently without order-dependent state.
const WORK_TOOL = 'genui.catalog';
const WORK_WIRE = WORK_TOOL.replaceAll('.', '_');
const LIFECYCLE = '从首页启动隔离目标';
const TEXT_ONLY = '只说明不行动的目标';
const REVOKED = '等待模型恢复后重试的目标';
const rounds = new Map([
  [LIFECYCLE, { 1: ['load', 'work', 'text'], 2: ['ask'], 3: ['load', 'work', 'finish'] }]
]);
const content = (value) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? ''));
const turnOf = (messages) => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user' && !content(message.content).startsWith('Current runtime context'))
      return { index, text: content(message.content) };
  }
  return { index: -1, text: '' };
};
const calls = [];
const wire = createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fixture', object: 'model', owned_by: 'fixture' }] }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: '目标启动检查' }, finish_reason: 'stop' }
          ]
        })
      );
      return;
    }
    const turn = turnOf(body.messages);
    const wake = /\[goal continuation (\d+)\] ([^\n]+)/.exec(turn.text);
    const beats = wake ? (rounds.get(wake[2])?.[Number(wake[1])] ?? ['text']) : ['text'];
    const names = (body.tools ?? []).map((tool) => tool.function?.name);
    // Steps count the tool results served after the input of this round.
    const served = body.messages
      .slice(turn.index + 1)
      .filter((message) => message.role === 'tool').length;
    const offered = beats.filter(
      (beat) => beat !== 'load' || !(served === 0 && names.includes(WORK_WIRE))
    );
    let beat = offered[served] ?? 'text';
    const work = body.messages
      .slice(turn.index + 1)
      .flatMap((message) => message.tool_calls ?? [])
      .find((call) => call.function?.name === WORK_WIRE);
    if (beat === 'finish' && !work?.id) beat = 'text';
    let call;
    if (beat === 'load') call = { name: 'tools_load', arguments: { names: [WORK_TOOL] } };
    if (beat === 'work') call = { name: WORK_WIRE, arguments: {} };
    if (beat === 'ask')
      call = {
        name: 'session_question',
        arguments: { question: '隔离检查需要你确认下一步。', options: ['继续', '停止'] }
      };
    if (beat === 'finish')
      call = {
        name: 'agent_finish',
        arguments: {
          status: 'completed',
          summary: '已读取隔离宿主的界面协议目录。',
          goalCompletion: {
            objective: wake[2],
            summary: '已通过真实工具读取隔离宿主公布的界面协议。',
            criteria: [{ requirement: '从隔离宿主读取界面协议目录', callIds: [work.id] }]
          }
        }
      };
    calls.push({
      wake: wake ? Number(wake[1]) : null,
      objective: wake?.[2] ?? null,
      step: beat,
      names,
      messages: body.messages
    });
    const id = `goal-${wake?.[1] ?? 'turn'}-${beat}-${createHash('sha256').update(turn.text).digest('hex').slice(0, 12)}`;
    const delta = call
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.arguments) }
            }
          ]
        }
      : { role: 'assistant', content: '本轮只说明，不调用工具。' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const entry of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
    ])
      res.write(
        `data: ${JSON.stringify({ id: 'goal-launch-fixture', object: 'chat.completion.chunk', ...entry })}\n\n`
      );
    res.end('data: [DONE]\n\n');
  } catch (error) {
    if (res.headersSent) res.end();
    else {
      res.writeHead(500);
      res.end(String(error));
    }
  }
});
await new Promise((done) => wire.listen(0, '127.0.0.1', done));
const portReservation = createServer();
await new Promise((done) => portReservation.listen(0, '127.0.0.1', done));
const port = portReservation.address().port;
await new Promise((done) => portReservation.close(done));
const origin = `http://127.0.0.1:${port}`;
let host, browser;
const errors = [],
  consoleErrors = [],
  failedRequests = [],
  rejectedResponses = [];
try {
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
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
      identity: { mode: 'local-default', localOrigin: origin, cookieName: 'isolated_goal_launch' },
      dev: { ui: { upstream } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'goal-launch',
        state: async () => 'available',
        current: async () => ({ keyId: 'goal-launch', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1512, height: 982 } });
  const boot = await context.request.post(`${origin}/api/v1/auth/local-default`, {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(boot.status(), 200);
  const post = async (path, data, status = 200) => {
    const response = await context.request.post(`${origin}${path}`, { data });
    assert.equal(response.status(), status, await response.text());
    return response.json();
  };
  const get = async (path) => {
    const response = await context.request.get(`${origin}${path}`);
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  const provider = await post(
    '/api/v1/model-providers?scope=own',
    {
      providerKey: 'fixture',
      name: '目标隔离模型',
      baseUrl: `http://127.0.0.1:${wire.address().port}/v1`,
      apiKey: 'fixture-only'
    },
    201
  );
  const model = await post(
    '/api/v1/models?scope=own',
    {
      providerId: provider.data.id,
      modelId: 'fixture',
      name: '目标隔离模型',
      upstreamModelId: 'fixture',
      protocol: 'openai.chat',
      contextLength: 100000,
      maxOutputTokens: 1024
    },
    201
  );
  await post('/api/self/v1/models/default', { defaultModelId: model.data.id });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 600));
  });
  page.on('requestfailed', (request) =>
    failedRequests.push(
      `${request.method()} ${request.url()} ${request.failure()?.errorText ?? ''}`
    )
  );
  page.on('response', async (response) => {
    if (response.status() < 400) return;
    const body = (await response.text().catch(() => '')).slice(0, 300);
    rejectedResponses.push(
      `${response.request().method()} ${response.url()} ${response.status()} ${body}`
    );
  });
  page.setDefaultTimeout(20000);
  await page.goto(`${origin}/session`, { waitUntil: 'domcontentloaded' });
  // A development UI compiles its module graph on the first load.
  await page
    .getByRole('button', { name: '配置模型与执行偏好', exact: true })
    .click({ timeout: 120000 });
  await page.getByRole('menuitem', { name: /^模型/ }).click();
  await page.getByRole('button', { name: '目标隔离模型，个人供应商', exact: true }).click();
  await page
    .getByRole('menuitemradio', { name: '目标隔离模型，供应商：目标隔离模型', exact: true })
    .click();
  await page.keyboard.press('Escape');
  const submittedText = (request) => {
    try {
      return request.postDataJSON()?.text;
    } catch {
      return undefined;
    }
  };
  // Goal mode sends one ordinary input whose text carries the leading command.
  const isGoalLaunch = (request) =>
    request.method() === 'POST' &&
    /\/session-inputs$/.test(new URL(request.url()).pathname) &&
    /^\/goal\s/.test(submittedText(request) ?? '');
  const goalPosts = [];
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      /\/sessions\/[^/]+\/goals$/.test(new URL(request.url()).pathname)
    )
      goalPosts.push(request.url());
  });
  // The composer offers the goal as an extension choice. The draft then asks
  // for the objective; the text typed afterwards is sent with the leading command.
  const GOAL_OPTION = /^目标\s*\/goal/;
  // The unified home keeps its own composer hidden behind the open route; role
  // queries reach only the composer of the current page.
  const textbox = page.getByRole('textbox', { name: '消息输入', exact: true });
  const goalModeReady = () =>
    waitFor(
      () => textbox.getAttribute('placeholder'),
      (value) => value === '写下要达成的目标…',
      'the goal choice to switch the draft'
    );
  const selectGoalMode = async () => {
    await page.getByRole('button', { name: '打开扩展菜单', exact: true }).click();
    await page.getByRole('option', { name: GOAL_OPTION }).click();
    await goalModeReady();
  };
  const launch = async (text) => {
    await textbox.type(text);
    const accepted = page.waitForResponse((response) => isGoalLaunch(response.request()));
    await page.getByRole('button', { name: '发送', exact: true }).click();
    const response = await accepted;
    const receipt = await response.json();
    assert.equal(response.status(), 200, JSON.stringify(receipt));
    assert.ok(receipt.goalId, JSON.stringify(receipt));
    return { ...receipt, body: response.request().postDataJSON() };
  };
  const goalView = async (sessionId, goalId) =>
    (await get(`/api/v1/sessions/${sessionId}/goals`)).goals.find((entry) => entry.id === goalId);
  const waitFor = async (read, check, label, timeout = 20000, describe = (value) => value) => {
    const deadline = Date.now() + timeout;
    for (;;) {
      const value = await read();
      if (check(value)) return value;
      if (Date.now() > deadline) assert.fail(`${label}: ${JSON.stringify(describe(value))}`);
      await new Promise((done) => setTimeout(done, 100));
    }
  };
  const inputsOf = async (goal) =>
    host.runtime.context.personalLocalSessions.admission.listInputs(
      { tenantId: goal.tenantId },
      goal.sessionId
    );
  const wakes = (inputs, goalId) =>
    inputs.filter((input) => input.authorityCeiling?.goalContinuation?.goalId === goalId);
  const wakeRounds = (inputs, goalId) =>
    wakes(inputs, goalId).map((input) => [
      input.authorityCeiling.goalContinuation.wake,
      input.authorityCeiling.executionOptions?.taskMode
    ]);
  const beats = (objective) =>
    calls.filter((call) => call.objective === objective).map((call) => `${call.wake}:${call.step}`);
  const roundOf = (goal) => {
    const round = goal.authorization?.round;
    return round && { wake: round.wake, outcome: round.outcome, streak: round.streak };
  };
  const brief = (goal) =>
    goal && {
      status: goal.status,
      attention: goal.attention,
      nextWake: goal.nextWake,
      quota: goal.quota,
      round: roundOf(goal),
      completion: goal.completion && {
        kind: goal.completion.kind,
        evidence: goal.completion.evidence
      }
    };
  const pausedGoal = (sessionId, goalId, reason, timeout = 120000) =>
    waitFor(
      () => goalView(sessionId, goalId),
      (view) => view?.status === 'paused' && view.attention?.reason === reason,
      `the goal to pause for ${reason}`,
      timeout,
      brief
    );
  const idle = (sessionId) =>
    waitFor(
      async () => {
        const { session } = await get(`/api/v1/sessions/${sessionId}`);
        return session.mainRunId
          ? ((await host.runs.store.getRun(session.mainRunId))?.status ?? null)
          : null;
      },
      (status) => status === 'succeeded',
      'the session to go idle'
    );
  // The goal pane is a workspace tab: the conversation header opens the
  // workspace, whose start page lists the pane under its further tools.
  const goalPane = page.locator('.sess-goal-pane');
  const openGoals = async () => {
    if (!(await goalPane.isVisible())) {
      await page.getByRole('button', { name: /^(打开|恢复)工作区$/ }).click();
      if (!(await goalPane.isVisible())) {
        await page.getByRole('button', { name: '更多工具', exact: true }).click();
        await page.getByRole('menuitem', { name: '目标与续行', exact: true }).click();
        await page.keyboard.press('Escape');
      }
    }
    await goalPane.waitFor();
  };
  const card = (objective) =>
    page.locator('.sess-goal-pane .sess-goal-card').filter({ hasText: objective }).first();
  const questionCard = page.locator('.sess-question-host[data-kind="question"]');
  const goalRegion = page.locator('section.sess-plan[aria-label="目标"]');
  const liveLabel = page.locator('.sess-live-label').filter({ hasText: '正在回复' });
  let sessionId;
  await selectGoalMode();
  await page.screenshot({ path: join(evidence, 'goal-mode.png'), animations: 'disabled' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await goalModeReady();
  report.checks.push('homepage goal selection survives reload');
  const first = await launch(LIFECYCLE);
  sessionId = first.sessionId;
  await page.waitForURL(`**/session/${sessionId}`);
  // A round settles before the goal records its outcome, so a paused goal is
  // the one quiescent state of a natural goal.
  const asked = await pausedGoal(sessionId, first.goalId, 'awaiting_answer');
  report.goals.awaitingAnswer = brief(asked);
  assert.equal(asked.quota, null);
  assert.equal(asked.tokenUsage, undefined);
  assert.equal(first.body.executionOptions.taskMode, 'execute');
  assert.equal(first.body.modelId, model.data.id);
  assert.equal(asked.authorization.execution.modelId, model.data.id);
  assert.equal(asked.authorization.sourceInputSeq, first.inputSeq);
  const firstInputs = await inputsOf(asked);
  const source = firstInputs.find((input) => input.id === first.inputId);
  assert.equal(source.kind, 'context');
  assert.equal(source.actorType, 'human');
  assert.equal(source.status, 'attached');
  assert.deepEqual(wakeRounds(firstInputs, first.goalId), [
    [1, 'execute'],
    [2, 'execute']
  ]);
  assert.deepEqual(beats(LIFECYCLE), ['1:load', '1:work', '1:text', '2:ask']);
  const firstRound = calls.find((call) => call.objective === LIFECYCLE);
  assert.ok(content(firstRound.messages[0].content).includes('当前是持续目标的第 1 轮'));
  assert.ok(JSON.stringify(firstRound.messages).includes(`[goal continuation 1] ${LIFECYCLE}`));
  report.checks.push(
    'the homepage composer starts a natural goal: the objective rests in the session as context, its rounds run in execute mode with the selected model, a working round continues at once, and nothing is budgeted'
  );
  await questionCard.waitFor();
  await questionCard.getByText('隔离检查需要你确认下一步。').waitFor();
  assert.equal(await textbox.count(), 0);
  await openGoals();
  await card(LIFECYCLE).getByText('等待处理', { exact: true }).waitFor();
  await card(LIFECYCLE).getByText('目标在等待你的回答。').waitFor();
  await goalRegion
    .getByText('在“打开工作区 → 更多工具 → 目标与续行”中重试。', { exact: false })
    .waitFor();
  await page.screenshot({ path: join(evidence, 'goal-question.png'), animations: 'disabled' });
  report.checks.push(
    'a blocking question asked inside a round pauses the goal, replaces the composer and is listed as waiting in the goal pane'
  );
  const open = (await get(`/api/v1/sessions/${sessionId}/questions`)).questions;
  assert.equal(open.length, 1);
  assert.equal(open[0].question, '隔离检查需要你确认下一步。');
  assert.deepEqual(open[0].options, ['继续', '停止']);
  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      /\/questions\/answers$/.test(new URL(response.url()).pathname)
  );
  await questionCard.getByRole('radio', { name: '继续', exact: true }).click();
  await questionCard.getByRole('button', { name: '回答', exact: true }).click();
  const answer = await sent;
  const answerBody = answer.request().postDataJSON();
  assert.equal(answer.status(), 200, await answer.text());
  assert.equal(answerBody.answers.length, 1);
  assert.equal(answerBody.answers[0].questionId, open[0].questionId);
  assert.equal(answerBody.answers[0].answer, '继续');
  report.answer = answerBody;
  const completed = await waitFor(
    () => goalView(sessionId, first.goalId),
    (view) => view?.status === 'complete',
    'the goal to complete',
    120000,
    brief
  );
  report.goals.completed = brief(completed);
  await questionCard.waitFor({ state: 'hidden' });
  await idle(sessionId);
  assert.equal(completed.completion.kind, 'agent_reported');
  assert.deepEqual(
    completed.completion.evidence.map((entry) => entry.tool),
    ['genui.catalog']
  );
  assert.match(completed.completion.evidence[0].callId, /^tool:goal-3-work-/);
  assert.equal(completed.quota, null);
  assert.deepEqual(beats(LIFECYCLE), [
    '1:load',
    '1:work',
    '1:text',
    '2:ask',
    '3:load',
    '3:work',
    '3:finish'
  ]);
  assert.deepEqual(wakeRounds(await inputsOf(completed), first.goalId), [
    [1, 'execute'],
    [2, 'execute'],
    [3, 'execute']
  ]);
  report.checks.push(
    'answering in the real question card continues the goal, and a round that finishes with committed tool evidence completes it'
  );
  await page.reload({ waitUntil: 'domcontentloaded' });
  await liveLabel.waitFor({ state: 'hidden' });
  await goalRegion.filter({ hasText: '智能体报告完成' }).first().waitFor();
  assert.equal(await page.locator('section.sess-plan[aria-label="计划"]').count(), 0);
  assert.equal(await page.getByText(/\[goal continuation/).count(), 0);
  await page.screenshot({ path: join(evidence, 'goal-session.png'), animations: 'disabled' });
  report.checks.push(
    'the timeline shows the goal apart from plans, and automatic wakes are not presented as user messages'
  );
  await openGoals();
  const completedCard = card(LIFECYCLE);
  await completedCard.getByText('智能体报告完成', { exact: true }).waitFor();
  await completedCard.getByText('查看完成依据（1 项）', { exact: true }).click();
  await completedCard.getByText('从隔离宿主读取界面协议目录', { exact: true }).waitFor();
  await page.screenshot({
    path: join(evidence, 'goal-completion-report.png'),
    animations: 'disabled'
  });
  report.checks.push(
    'the completed goal survives reload and its report names the tool evidence behind the completion'
  );
  await selectGoalMode();
  const second = await launch(TEXT_ONLY);
  assert.equal(second.sessionId, sessionId);
  const stalled = await pausedGoal(sessionId, second.goalId, 'no_progress');
  report.goals.noProgress = brief(stalled);
  await idle(sessionId);
  assert.equal(stalled.nextWake, null);
  assert.equal(stalled.quota, null);
  assert.deepEqual(roundOf(stalled), { wake: 2, outcome: 'stalled', streak: 2 });
  assert.deepEqual(beats(TEXT_ONLY), ['1:text', '2:text']);
  assert.deepEqual(wakeRounds(await inputsOf(stalled), second.goalId), [
    [1, 'execute'],
    [2, 'execute']
  ]);
  await card(TEXT_ONLY).getByText('等待处理', { exact: true }).waitFor();
  await card(TEXT_ONLY).getByText('连续两轮没有取得进展，目标已暂停。').waitFor();
  assert.equal((await goalView(sessionId, first.goalId)).status, 'complete');
  report.checks.push(
    'rounds that only talk pause the goal after two stalled rounds, and the pane asks for a supplement'
  );
  // Revoke the selected model before the launch reaches the host. The UI does
  // not inject a refused result.
  let revoked = false;
  const revocation = {};
  await page.route(/\/api\/v1\/session-inputs$/, async (route) => {
    if (!revoked && isGoalLaunch(route.request())) {
      revoked = true;
      try {
        await post(`/api/v1/models/update?scope=own&id=${model.data.id}`, { status: 'disabled' });
      } catch (error) {
        revocation.error = String(error);
      }
    }
    await route.continue();
  });
  const callsBefore = calls.length;
  await selectGoalMode();
  const refused = await launch(REVOKED);
  assert.deepEqual(revocation, {});
  assert.equal(refused.sessionId, sessionId);
  const unavailable = await pausedGoal(sessionId, refused.goalId, 'model_unavailable');
  report.goals.modelUnavailable = brief(unavailable);
  await idle(sessionId);
  assert.equal(unavailable.nextWake, null);
  assert.equal(unavailable.quota, null);
  assert.equal(calls.length, callsBefore);
  assert.equal(wakes(await inputsOf(unavailable), refused.goalId).length, 0);
  assert.equal((await goalView(sessionId, second.goalId)).status, 'stopped');
  const refusedCard = card(REVOKED);
  await refusedCard.getByText('等待处理', { exact: true }).waitFor();
  await refusedCard.getByText('所选模型当前不可用或授权已变化。').waitFor();
  await page.screenshot({ path: join(evidence, 'goal-refused.png'), animations: 'disabled' });
  await post(`/api/v1/models/update?scope=own&id=${model.data.id}`, { status: 'enabled' });
  await refusedCard.getByRole('button', { name: '继续', exact: true }).click();
  const recovered = await pausedGoal(sessionId, refused.goalId, 'no_progress');
  report.goals.recovered = brief(recovered);
  assert.deepEqual(roundOf(recovered), { wake: 2, outcome: 'stalled', streak: 2 });
  assert.deepEqual(beats(REVOKED), ['1:text', '2:text']);
  assert.deepEqual(wakeRounds(await inputsOf(recovered), refused.goalId), [
    [1, 'execute'],
    [2, 'execute']
  ]);
  report.checks.push(
    'a model revoked before the first round pauses the goal without a model call, the next goal of the person ends the stalled one, and an explicit continue runs the rounds once the model is back'
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  // A narrow screen keeps the open goals tab, shown as a sheet over the
  // conversation; the person returns to the conversation to write.
  const backToConversation = page.getByRole('button', { name: '返回会话', exact: true });
  await backToConversation.waitFor();
  await refusedCard.getByText('连续两轮没有取得进展，目标已暂停。').waitFor();
  await page.screenshot({ path: join(evidence, 'goal-pane-narrow.png'), animations: 'disabled' });
  await backToConversation.click();
  await backToConversation.waitFor({ state: 'hidden' });
  await textbox.waitFor();
  // The compact header names the workspace entry differently; the hint follows it.
  await page
    .locator('section.sess-plan[aria-label="目标"]')
    .filter({ hasText: REVOKED })
    .getByText('在“工具 → 更多工具 → 目标与续行”中重试。', { exact: false })
    .waitFor();
  await page.getByRole('button', { name: '打开扩展菜单', exact: true }).click();
  // The narrow add sheet names the choice by its action, not by its command.
  const goalOption = page.getByRole('option', { name: /^设定目标/ });
  await goalOption.waitFor();
  assert.ok(await goalOption.isEnabled());
  const optionBounds = await goalOption.boundingBox();
  assert.ok(
    optionBounds && optionBounds.x >= 0 && optionBounds.x + optionBounds.width <= 391,
    JSON.stringify(optionBounds)
  );
  await page.screenshot({ path: join(evidence, 'goal-mode-narrow.png'), animations: 'disabled' });
  await goalOption.click();
  await goalModeReady();
  const cancelGoal = page.getByRole('button', { name: '移除指令 目标', exact: true });
  await cancelGoal.waitFor();
  await cancelGoal.click();
  await cancelGoal.waitFor({ state: 'hidden' });
  assert.notEqual(await textbox.getAttribute('placeholder'), '写下要达成的目标…');
  report.checks.push(
    'at 390px the goals tab returns to the conversation, and the add sheet offers the goal choice, selects it and lets the person cancel it'
  );
  assert.deepEqual(goalPosts, []);
  assert.deepEqual(errors, []);
  // A host refuses requests of features it does not assemble; none of them may
  // belong to the flows checked here.
  assert.deepEqual(
    rejectedResponses.filter((entry) =>
      /\/session-inputs|\/goals|\/questions|session-commands\/standard/.test(entry)
    ),
    []
  );
  assert.deepEqual(
    consoleErrors.filter((line) => !line.startsWith('Failed to load resource:')),
    []
  );
  report.rounds = calls.map(({ wake, objective, step }) => ({ wake, objective, step }));
  report.rejectedResponses = rejectedResponses;
  report.passed = true;
} catch (error) {
  report.error = error.stack ?? String(error);
  report.pageErrors = errors.slice(-10);
  report.consoleErrors = consoleErrors.slice(-20);
  report.failedRequests = failedRequests.slice(-20);
  report.rejectedResponses = rejectedResponses.slice(-20);
  report.rounds = calls.map(({ wake, objective, step }) => ({ wake, objective, step }));
  const page = browser?.contexts()[0]?.pages()[0];
  if (page) {
    report.visibleText = (await page.locator('body').innerText()).slice(-6000);
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  wire.closeAllConnections();
  await new Promise((done) => wire.close(done));
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

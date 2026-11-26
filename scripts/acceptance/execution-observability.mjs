// Real local service, SQLite, API and browser; controlled stored facts, no model calls.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SessionService, SessionItemProjection } from '@keeco/session';
import { SessionAdvance, recordSessionSkillAdoption } from '@keeco/execution-plane';
import { snapshotLoadedSkills } from '../../packages/execution-plane/dist/harness/skill-snapshot.js';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const root = await mkdtemp(join(tmpdir(), 'keeco-observability-'));
const evidence = resolve('.local/execution-observability');
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32);
const vault = {
  id: 'observability',
  state: async () => 'available',
  current: async () => ({ keyId: 'observability', key }),
  historical: async () => null,
  close: async () => {}
};
const config = configSchema.parse({
  server: { port },
  identity: {
    mode: 'local-default',
    localOrigin: origin,
    cookieName: `observe_${randomBytes(6).toString('hex')}`
  },
  personal: { dataRoot: join(root, 'owner') },
  artifacts: { directory: join(root, 'attachments') },
  logging: { level: 'warn' }
});
const report = {
  isolated: true,
  modelCalls: 0,
  fixtureFacts: true,
  checks: [],
  pageErrors: [],
  cleaned: false
};
let host, browser, page, cookie;
const persist = () => writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
const check = async (name) => {
  report.checks.push(name);
  await persist();
  console.log(`PASS ${name}`);
};
async function boot() {
  host = await startPersonalLocal(config, {
    admissionRuns: true,
    hostKey: vault,
    staticRoot: resolve('dist/client')
  });
  const response = await fetch(origin + '/api/v1/auth/local-default', {
    method: 'POST',
    headers: {
      origin,
      'content-type': 'application/json',
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    body: '{}'
  });
  assert.equal(response.status, 200);
  cookie = response.headers.get('set-cookie').split(';')[0];
}
async function read(path) {
  const response = await fetch(origin + path, { headers: { cookie, origin } });
  assert.equal(response.status, 200, path);
  return response.json();
}
async function browserCookies(context) {
  await context.addCookies([
    { name: cookie.split('=')[0], value: cookie.slice(cookie.indexOf('=') + 1), url: origin }
  ]);
}
try {
  await boot();
  const me = await read('/api/v1/me');
  const scope = { tenantId: me.scope.tenantId };
  const { store, admission, delegations } = host.runtime.context.personalLocalSessions;
  const sessionId = newEntityId(),
    runId = newEntityId();
  await store.createSession({
    ...scope,
    sessionId,
    workspaceId: config.runtime.workspaceId,
    ownerType: 'human',
    ownerId: me.scope.userId,
    title: '执行观测隔离验收',
    now: new Date()
  });
  const eventId = newEntityId();
  await store.appendEvents(scope, sessionId, [
    {
      eventId,
      type: 'input.accepted',
      source: { kind: 'acceptance', id: eventId, eventId },
      actor: { type: 'human', id: me.scope.userId },
      itemId: `input:${newEntityId()}`,
      payload: { text: '验证预置执行事实，不调用模型', inputSeq: 1 },
      occurredAt: new Date()
    }
  ]);
  const pin = { skillId: newEntityId(), revisionId: newEntityId() };
  const snapshot = snapshotLoadedSkills(
    [pin],
    [{ revisionId: pin.revisionId, text: '隔离技能固定内容', sourceTrust: 'hub' }]
  )[0];
  const adoption = {
    tenantId: me.scope.tenantId,
    runId,
    context: { sessionId, sourceInputSeq: 1 },
    skills: [{ ...pin, name: '隔离材料技能', snapshot }]
  };
  await recordSessionSkillAdoption(store, adoption);
  await recordSessionSkillAdoption(store, adoption);
  const service = new SessionService({
    store,
    admission,
    execution: {
      preflight: async () => ({ ok: true }),
      submitRun: async () => {
        throw Error('Acceptance must never execute a model');
      },
      cancelRun: async () => true
    }
  });
  const advance = new SessionAdvance({
    store,
    admission,
    service,
    delegations,
    runs: { getRun: async () => null }
  });
  const ids = [];
  for (const [index, state] of [
    'settled',
    'waiting_question',
    'failed',
    'awaiting_resolution'
  ].entries()) {
    const id = newEntityId();
    ids.push(id);
    assert.equal(
      (
        await delegations.createDelegation(scope, sessionId, {
          delegationId: id,
          parentRunId: runId,
          kind: 'task',
          taskPrompt: `隔离任务 ${index + 1}`,
          resultSchema: { type: 'string' },
          context: { taskPrompt: '验收事实', inputs: {} },
          recoveryCapability: null,
          depth: 1,
          resourceKeys: [],
          waitFor: index ? [ids[0]] : [],
          createdByType: 'human',
          createdById: me.scope.userId,
          authorityCeiling: {},
          executionScope: 'acceptance-controlled-remote',
          now: new Date()
        })
      ).outcome,
      'created'
    );
    if (state === 'settled')
      await delegations.settleDelegation(
        scope,
        sessionId,
        id,
        {
          status: 'settled',
          result: 'fixture',
          resultDigest: createHash('sha256').update('fixture').digest('hex'),
          resultValid: true,
          outputLength: 7
        },
        new Date()
      );
    else if (state === 'failed')
      await delegations.settleDelegation(
        scope,
        sessionId,
        id,
        { status: 'failed', failure: { code: 'acceptance_failure', message: '受控读取失败' } },
        new Date()
      );
    else await delegations.setDelegationState(scope, sessionId, id, state, new Date());
  }
  async function project() {
    await advance.advanceSession(scope, sessionId);
    await new SessionItemProjection({ store }).advance(scope, sessionId);
  }
  await project();
  await project();
  const items = await read(`/api/v1/sessions/${sessionId}/items`);
  assert.ok(JSON.stringify(items).includes(snapshot.digest));
  assert.equal(
    (await store.listItems(scope, sessionId)).filter(
      (i) => i.payload?.lastEventType === 'delegation.updated'
    ).length,
    4
  );
  await check('actual_sqlite_delegation_projection_and_skill_api_deduplicate');
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await browserCookies(context);
  page = await context.newPage();
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  await page.goto(`${origin}/session/${sessionId}`, { waitUntil: 'domcontentloaded' });
  // A fresh instance opens on a welcome dialog; dismiss it whichever action it offers.
  const dismissWelcome = async () => {
    try {
      await page
        .getByRole('button', { name: '先看看工作台', exact: true })
        .click({ timeout: 5000 });
    } catch {
      await page
        .locator('.ant-modal-close')
        .first()
        .click({ timeout: 5000 })
        .catch(() => {});
    }
  };
  await dismissWelcome();
  // Collaboration left the timeline: the status row's capsule lists the delegations and
  // opens the tab that holds every task with its prerequisites.
  const openTasks = async () => {
    if (!(await page.getByRole('tab', { name: '协作任务', selected: true }).count())) {
      await page.getByRole('button', { name: /^协作活动 · / }).click();
      const capsule = page.getByRole('dialog', { name: '协作活动' });
      await capsule.waitFor({ state: 'visible' });
      assert.ok((await capsule.innerText()).includes('隔离任务 2'));
      await capsule.getByRole('button', { name: /协作任务/ }).click();
    }
    // The list is a details element; the capsule's dialog carries the same name.
    const activities = page.locator('details[aria-label="协作活动"]');
    await activities.waitFor({ state: 'visible' });
    await activities.locator(':scope > summary').click();
    return activities;
  };
  let activities = await openTasks();
  assert.ok((await activities.innerText()).includes('完成 1 项 · 待关注 3 项'));
  await activities.getByText('隔离任务 2 · 等待答复', { exact: true }).click();
  assert.ok((await activities.innerText()).includes('依赖任务：隔离任务 1'));
  await page.getByText('已加载技能：隔离材料技能', { exact: true }).click();
  const skill = page.getByLabel('技能生效快照');
  await skill.waitFor({ state: 'visible' });
  assert.ok((await skill.innerText()).includes(pin.revisionId));
  assert.ok((await skill.innerText()).includes(snapshot.digest));
  await page.screenshot({ path: join(evidence, '01-snapshots-and-activity.png') });
  await check('browser_skill_revision_digest_stage_and_collaboration_wait_dependency');
  await delegations.settleDelegation(
    scope,
    sessionId,
    ids[1],
    {
      status: 'settled',
      result: 'fixture',
      resultDigest: createHash('sha256').update('fixture').digest('hex'),
      resultValid: false,
      outputLength: 7
    },
    new Date()
  );
  await project();
  await project();
  await page.reload({ waitUntil: 'domcontentloaded' });
  activities = await openTasks();
  assert.ok((await activities.innerText()).includes('完成 1 项 · 待关注 3 项'));
  assert.ok((await activities.innerText()).includes('隔离任务 2 · 结果校验未通过'));
  await check('invalid_result_not_counted_complete_and_updates_do_not_duplicate');
  await host.close();
  host = undefined;
  await boot();
  await browserCookies(context);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByText('已加载技能：隔离材料技能', { exact: true }).click();
  assert.ok((await page.getByLabel('技能生效快照').innerText()).includes(snapshot.digest));
  await page.screenshot({ path: join(evidence, '02-reopened.png') });
  assert.deepEqual(report.pageErrors, []);
  await check('host_restart_preserves_exact_skill_snapshot_and_activity_without_browser_errors');
} catch (error) {
  report.failure = String(error);
  if (page) {
    await writeFile(join(evidence, 'failure.txt'), await page.locator('body').innerText()).catch(
      () => {}
    );
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await persist();
}

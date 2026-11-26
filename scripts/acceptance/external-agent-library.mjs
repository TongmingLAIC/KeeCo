/** Isolated KeeCo database/browser; native application metadata is read-only. No model calls. */
/* global document, window */
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, realpath, readFile, access } from 'node:fs/promises';
import { parse } from 'yaml';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-native-library-')));
const evidence = resolve('.local/external-agent-library');
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32);
const report = {
  isolated: true,
  nativeMetadata: true,
  modelCalls: 0,
  providers: [],
  passed: false,
  cleaned: false
};
let host, browser;
const providers = [
  'workbuddy',
  'zcode',
  'codex',
  'claude-code',
  'deepseek-harness',
  'openclaw',
  'hermes-agent'
];
const daily = parse(await readFile(acceptancePath(undefined, 'config.yaml'), 'utf8'));
const launches = Object.fromEntries(
  Object.entries(daily.personal?.externalAgents ?? {}).map(([provider, launch]) => [
    provider,
    {
      ...launch,
      home: join(root, provider, 'profile'),
      workspaceRoot: join(root, provider, 'workspaces')
    }
  ])
);
try {
  host = await startPersonalLocal(
    configSchema.parse({
      server: { host: '127.0.0.1', port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `native_library_${randomBytes(6).toString('hex')}`
      },
      personal: { dataRoot: join(root, 'data'), externalAgents: launches },
      artifacts: { directory: join(root, 'attachments') },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'native-library-acceptance',
        chooseProjectDirectory: async () => {
          throw new Error('native session must resolve its existing directory');
        },
        state: async () => 'available',
        current: async () => ({ keyId: 'library', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const boot = await context.request.post(`${origin}/api/v1/auth/local-default`, {
    headers: {
      origin,
      'x-keeco-local-bootstrap': '1',
      'x-keeco-local-proof': host.issueLocalBootstrapProof()
    },
    data: {}
  });
  assert.equal(boot.status(), 200);
  for (const provider of providers) {
    const response = await context.request.get(
      `${origin}/api/v1/external-agents/${provider}/library`
    );
    assert.equal(response.status(), 200);
    const payload = await response.json();
    const data = payload.data ?? payload;
    assert.equal(data.state, 'ready');
    assert.equal(data.readOnly, true);
    assert.equal(data.canResume, false);
    if (['codex', 'zcode'].includes(provider)) assert.equal(data.source, 'native-protocol');
    assert.ok(data.projects.length > 0);
    assert.ok(data.sessions.length > 0);
    report.providers.push({
      provider,
      source: data.source,
      protocol: data.protocol,
      projects: data.projects.length,
      sessions: data.sessions.length,
      truncated: data.truncated
    });
  }
  const page = await context.newPage();
  const read = async (path) => {
    const response = await context.request.get(`${origin}${path}`);
    assert.equal(response.status(), 200);
    const value = await response.json();
    return value.data ?? value;
  };
  const before = await read('/api/v1/projects');
  await page.goto(`${origin}/market/agents?external=codex&tab=history`, {
    waitUntil: 'domcontentloaded'
  });
  await page.getByRole('heading', { name: 'Codex 的项目与会话' }).waitFor();
  await page
    .getByRole('button', { name: /个会话$/ })
    .first()
    .waitFor();
  assert.deepEqual(await read('/api/v1/projects'), before);
  const sessionList = await read('/api/v1/sessions');
  for (const provider of providers) {
    const library = await read(`/api/v1/external-agents/${provider}/library`);
    if (!library.resumeSupported) continue;
    const candidates = library.sessions.filter(
      (entry) => entry.projectPath && (provider !== 'codex' || entry.projectPath === process.cwd())
    );
    const existing = await Promise.all(
      candidates.map(async (entry) => ({
        entry,
        exists: await access(entry.projectPath).then(
          () => true,
          () => false
        )
      }))
    );
    const entry = existing.find((row) => row.exists)?.entry ?? candidates[0];
    assert.ok(entry);
    const open = async () => {
      const response = await context.request.post(
        `${origin}/api/v1/external-agents/${provider}/library/continue`,
        { headers: { origin }, data: { nativeRef: entry.externalRef } }
      );
      assert.equal(response.status(), 200);
      const value = await response.json();
      return (value.data ?? value).sessionId;
    };
    const sessionId = await open();
    assert.equal(await open(), sessionId);
    assert.match(
      sessionId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    assert.deepEqual(await read('/api/v1/projects'), before);
    assert.deepEqual(await read('/api/v1/sessions'), sessionList);
    const detail = await read(`/api/v1/sessions/${sessionId}`);
    assert.equal(detail.session.externalAgent.provider, provider);
    assert.equal(detail.session.externalAgent.sessionRef, entry.externalRef);
    assert.equal(detail.session.externalHistoryOnly, true);
    const draft = await context.request.post(`${origin}/api/v1/session-drafts`, {
      headers: { origin },
      data: {}
    });
    assert.equal(draft.status(), 201);
    const token = await draft.json();
    const denied = await context.request.post(`${origin}/api/v1/session-inputs`, {
      headers: { origin },
      data: {
        sessionId,
        submissionToken: (token.data ?? token).submissionToken,
        kind: 'advance',
        text: 'Do not run without the project grant.',
        externalAgent: provider
      }
    });
    assert.equal(denied.status(), 409);

    if (provider === 'codex') {
      assert.equal(detail.session.nativeHistory.state, 'ready');
      report.nativeHistoryMessages = detail.session.nativeHistory.messages.length;
    }
    if (provider === 'deepseek-harness') {
      const capabilities = await read('/api/v1/account/capability-authorizations');
      const capability = capabilities.capabilities.find(
        (entry) => entry.id === `external.${provider}.run`
      );
      assert.ok(capability?.registered);
      const enabled = await context.request.post(`${origin}/api/v1/account/capability-settings`, {
        headers: { origin },
        data: { capability: capability.id, enabled: true, revision: capability.settingsRevision }
      });
      assert.equal(enabled.status(), 200);
      const checked = await context.request.post(
        `${origin}/api/v1/external-agents/${provider}/setup/check`,
        { headers: { origin }, data: {}, timeout: 120_000 }
      );
      const setup = await checked.json();
      assert.equal((setup.data ?? setup).authMode, 'local');
      await page.goto(`${origin}/market/agents?external=${provider}&tab=history`, {
        waitUntil: 'domcontentloaded'
      });
      await page.getByTitle(entry.projectPath, { exact: true }).click();
      await page
        .getByRole('button', { name: /^在 KeeCo 中继续 / })
        .first()
        .waitFor();
      await page.screenshot({ path: join(evidence, 'desktop.png'), animations: 'disabled' });
      await page.goto(`${origin}/session/${sessionId}`, { waitUntil: 'domcontentloaded' });
      assert.equal(detail.session.externalAgent.resumeSupported, true);
      assert.equal(await page.getByRole('button', { name: '管理授权', exact: true }).count(), 0);
      const directorySettings = `${origin}/settings/capabilities/agents?external=${provider}&directorySession=${sessionId}`;
      await page.goto(directorySettings, { waitUntil: 'domcontentloaded' });
      const chosen = page.waitForResponse((response) =>
        response.url().endsWith(`/${provider}/projects/choose`)
      );
      await page.getByRole('button', { name: '管理目录授权', exact: true }).click();
      const chosenResponse = await chosen;
      assert.equal(chosenResponse.status(), 200, JSON.stringify(await chosenResponse.json()));
      const dialog = page.getByRole('dialog');
      const approve = dialog.getByRole('button', { name: '授权访问目录', exact: true });
      await approve.waitFor();
      await page.screenshot({
        path: join(evidence, 'consent-desktop.png'),
        animations: 'disabled'
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: join(evidence, 'consent-narrow.png'), animations: 'disabled' });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true
      );
      await page.setViewportSize({ width: 1440, height: 1000 });
      await approve.click();
      await dialog.getByText('目录已授权。').waitFor();
      const activePath = `/api/v1/external-agents/${provider}/projects/active?sessionId=${sessionId}`;
      assert.equal((await read(activePath)).grant.state, 'active');
      await dialog.getByRole('button', { name: '撤销目录授权', exact: true }).click();
      await dialog.getByText('目录授权已撤销。').waitFor();
      assert.equal((await read(activePath)).grant, null);
      await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();
      report.directoryGrant = 'approved-and-revoked-in-agent-management';
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(evidence, 'narrow.png'), animations: 'disabled' });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true
  );
  report.passed = true;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}

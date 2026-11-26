/** Isolated KeeCo database/browser; native application metadata is read-only. No model calls. */
/* global document, window */
import { acceptancePath } from './acceptance-location.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile, realpath, readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-native-library-')));
const evidence = resolve(
  process.env.KEECO_NATIVE_HISTORY_EVIDENCE ?? '.local/native-agent-history'
);
await mkdir(evidence, { recursive: true });
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://127.0.0.1:${port}`;
const key = randomBytes(32);
const cookieName = `native_library_${randomBytes(6).toString('hex')}`;
const report = {
  isolated: true,
  nativeHistory: true,
  modelCalls: 0,
  providers: [],
  passed: false,
  cleaned: false
};
let host, browser;
const supported = [
  'workbuddy',
  'deepseek-harness',
  'openclaw',
  'hermes-agent',
  'kimi-work',
  'cursor'
];
const providers = process.env.KEECO_NATIVE_HISTORY_PROVIDERS?.split(',') ?? supported.slice(0, 5);
assert.ok(providers.length && providers.every((provider) => supported.includes(provider)));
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
        cookieName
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
  const login = await host.accounts.localDefault({
    ip: null,
    userAgent: 'isolated-native-history'
  });
  const owner = await host.accounts.ownerUser(login.login.principal.authentication.accountId);
  assert.ok(owner);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  await context.addCookies([{ name: cookieName, value: login.login.token, url: origin }]);
  const page = await context.newPage();
  const get = async (path) => {
    const response = await context.request.get(`${origin}${path}`, { timeout: 120000 });
    assert.equal(response.status(), 200);
    const payload = await response.json();
    return payload.data ?? payload;
  };
  for (const provider of providers) {
    const native = await get(`/api/v1/external-agents/${provider}/library`);
    assert.equal(native.state, 'ready');
    let selected;
    const catalog = host.runtime.context.nativeAgentCatalog;
    for (const entry of native.sessions) {
      const history = await catalog.library.history(provider, entry.externalRef);
      if (
        history.state === 'ready' &&
        history.messages.some((row) => row.role === 'input') &&
        history.messages.some((row) => row.role === 'agent')
      ) {
        const id = await catalog.links.linkObservedSession(actor, provider, entry);
        selected = (await get(`/api/v1/sessions/${id}`)).session;
        break;
      }
    }
    assert.ok(selected, `${provider}: real user and assistant history required`);
    const before = selected.nativeHistory.messages;
    await page.goto(`${origin}/session/${selected.id}`, { waitUntil: 'domcontentloaded' });
    await page.locator('.sess-turn').first().waitFor({ timeout: 120000 });
    assert.equal(await page.locator('.external-model-source').count(), 0);
    const text = await page.locator('[aria-label="会话时间线"]').innerText();
    const user = before.find((row) => row.role === 'input');
    assert.ok(
      text.includes(user.text.slice(0, Math.min(user.text.length, 30))),
      `${provider}: native user text rendered`
    );
    assert.ok(!text.includes('历史正文尚未在此显示'));
    // Native conversations can contain credentials pasted by their author.
    // Verify the original DOM above; redact code blocks in retained evidence only.
    await page.screenshot({
      path: join(evidence, `${provider}.png`),
      animations: 'disabled',
      mask: [page.locator('pre')]
    });
    const again = (await get(`/api/v1/sessions/${selected.id}`)).session;
    assert.deepEqual(again.nativeHistory.messages, before);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.sess-turn').first().waitFor({ timeout: 120000 });
    report.providers.push({
      provider,
      messages: before.length,
      characters: before.reduce((n, row) => n + row.text.length, 0),
      truncated: selected.nativeHistory.truncated,
      realHistory: true,
      sharedTimeline: true,
      reloadStable: true
    });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true
  );
  await page.screenshot({
    path: join(evidence, 'narrow.png'),
    animations: 'disabled',
    mask: [page.locator('pre')]
  });
  report.passed = true;
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}

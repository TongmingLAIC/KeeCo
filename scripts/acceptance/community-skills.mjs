/* global document, innerWidth */
// Real community Go services + KeeCo SQLite, all owned by disposable acceptance fixtures.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { SkillHubClient } = await pluginTool('skills.community');

const fixture = JSON.parse(
  await readFile(
    process.env.COMMUNITY_PREVIEW_INFO ?? '/tmp/keeco-community-skill-preview.json',
    'utf8'
  )
);
for (const value of Object.values(fixture.endpoints))
  assert.match(value, /^http:\/\/127\.0\.0\.1:\d+$/);
const directory = await mkdtemp(join(tmpdir(), 'keeco-community-acceptance-'));
const evidence = resolve('.local/community-skills-acceptance');
await mkdir(evidence, { recursive: true });
const server = createServer();
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const port = server.address().port;
await new Promise((done) => server.close(done));
const origin = `http://127.0.0.1:${port}`;
const hubOrigin = 'https://hub.acceptance.example',
  publishOrigin = 'https://publisher.acceptance.example';
const previousFetch = SkillHubClient.prototype.rawFetch;
// Test-only transport injection. Production TLS/DNS/SSRF policy remains unchanged.
SkillHubClient.prototype.rawFetch = async function (url, init) {
  const target = new URL(url);
  const endpoint =
    target.origin === hubOrigin
      ? fixture.endpoints.community
      : target.origin === publishOrigin
        ? fixture.endpoints.admin
        : null;
  assert.ok(endpoint, 'Only fixture destinations may be contacted');
  return fetch(endpoint + target.pathname + target.search, { ...init, redirect: 'manual' });
};
const report = {
  passed: false,
  cleaned: false,
  realCommunityBackend: true,
  realModel: false,
  checks: [],
  pageErrors: []
};
let host, browser, page;
async function community(
  path,
  { token, body, status = 200, role = 'admin', method = body ? 'POST' : 'GET' } = {}
) {
  const response = await fetch(fixture.endpoints[role] + '/api' + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  assert.equal(response.status, status, `${method} ${path}: HTTP ${response.status}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}
async function login(username) {
  const verifier = randomBytes(32).toString('base64url');
  const redirect_uri = fixture.adminOrigin + '/oauth/callback';
  const auth = await community('/oauth/authorize', {
    body: {
      client_id: 'admin',
      response_type: 'code',
      redirect_uri,
      state: randomBytes(16).toString('hex'),
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      username,
      password: fixture.password
    }
  });
  return community('/oauth/token', {
    body: {
      client_id: 'admin',
      grant_type: 'authorization_code',
      redirect_uri,
      code: new URL(auth.redirect_uri).searchParams.get('code'),
      code_verifier: verifier
    }
  });
}
try {
  const admin = await login('admin'),
    owner = await login('owner'),
    contributor = await login('outsider');
  const mint = (session) =>
    community('/skills/tokens', {
      token: session.access_token,
      body: {
        name: 'KeeCo isolated interop',
        scopes: ['skills:publish'],
        expiresAt: new Date(Date.now() + 3600000).toISOString()
      }
    });
  const ownerToken = await mint(owner);
  const suffix = randomBytes(4).toString('hex');
  const name = `社区联调技能 ${suffix}`;
  const makeDraft = (version) => ({
    slug: `keeco-interop-${suffix}`,
    name,
    summary: '隔离联调技能',
    description: '隔离联调正文',
    version,
    source: 'upload',
    files: [
      {
        path: 'SKILL.md',
        contentBase64: Buffer.from(
          `---\nname: original-skill\ndescription: Interop fixture\nversion: ${version}\n---\n\nOriginal instructions 中文.\n`
        ).toString('base64')
      }
    ],
    compatibility: { operatingSystems: [platform()], clientTypes: ['desktop'] },
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { name, summary: '隔离联调技能', description: '隔离联调正文' },
        en: {
          name: `Community interop ${suffix}`,
          summary: 'Isolated skill',
          description: 'Isolated body'
        }
      }
    },
    changelog: 'Isolated version'
  });
  const remote = await community('/skills/publish', {
    token: ownerToken.token,
    body: { ...makeDraft('1.0.0'), idempotencyKey: `keeco-acceptance-${suffix}-create` },
    status: 201
  });
  const approve = async (id) => {
    const current = await community('/capabilities/detail?id=' + id, { token: admin.access_token });
    await community('/admin/skills/review', {
      token: admin.access_token,
      body: {
        id,
        status: 'approved',
        revision: current.reviewRevision,
        reason: 'Isolated interop acceptance'
      }
    });
  };
  await approve(remote.id);
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { port },
      personal: {
        dataRoot: join(directory, 'data'),
        externalAgents: {
          codex: null,
          claudeCode: null,
          opencode: null,
          zcode: null,
          workbuddy: null
        }
      },
      artifacts: { directory: join(directory, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: 'community_skills_' + suffix
      },
      pluginCommunity: {
        origin: fixture.communityOrigin,
        publishOrigin: fixture.adminOrigin,
        identityKeyFile: fixture.identityKeyFile
      },
      skillHub: { sources: [{ key: 'community', origin: hubOrigin, publishOrigin }] },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      logging: { level: 'error' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'community-acceptance',
        state: async () => 'available',
        current: async () => ({ keyId: 'community-acceptance', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  assert.equal(
    (
      await context.request.post(origin + '/api/v1/auth/local-host', {
        headers: {
          origin,
          'x-keeco-local-bootstrap': '1',
          'x-keeco-local-proof': host.issueLocalBootstrapProof('desktop-session')
        },
        data: {}
      })
    ).status(),
    200
  );
  const api = async (path, data) => {
    const response =
      data === undefined
        ? await context.request.get(origin + path)
        : await context.request.post(origin + path, { data, headers: { origin } });
    assert.ok(response.ok(), `${path}: ${response.status()}`);
    return response.json();
  };
  const search = await api('/api/v1/skills/hub/search', {
    sourceKey: 'community',
    queryInfo: suffix,
    uninstalledOnly: true
  });
  assert.equal(search.data.total, 1);
  assert.equal(search.data.items[0].remoteAssetId, remote.id);
  assert.equal(search.data.items[0].i18n.translations.en.name, `Community interop ${suffix}`);
  const client = new SkillHubClient({
    sources: [{ key: 'community', origin: hubOrigin }],
    credentials: { resolveApiKey: async () => null }
  });
  const mcp = await client.searchMcp('community', {
    target: { operatingSystem: platform(), clientType: 'desktop' },
    queryInfo: suffix
  });
  assert.equal(mcp.items[0].remoteAssetId, remote.id);
  report.checks.push(
    'Real MCP initialize/list/call and REST search agree; OS/client filters and i18n retained'
  );
  page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  await page.goto(origin + '/market/skills?tab=discover&hubQuery=' + suffix);
  const skip = page.getByRole('button', { name: '先看看工作台', exact: true });
  await skip.waitFor();
  await skip.click();
  await skip.waitFor({ state: 'hidden' });
  await page.getByText(name, { exact: true }).first().click();
  await page.getByRole('button', { name: '获取 v1.0.0', exact: true }).click();
  await page.getByRole('button', { name: '确认安装', exact: true }).click();
  await page.getByText('；可在「已安装」中使用。', { exact: false }).waitFor();
  const installed = (await api('/api/v1/skills/hub/installed')).data.find(
    (item) => item.remoteAssetId === remote.id
  );
  assert.ok(installed?.skill?.id);
  assert.equal(
    (
      await api('/api/v1/skills/hub/search', {
        sourceKey: 'community',
        queryInfo: suffix,
        uninstalledOnly: true
      })
    ).data.total,
    0
  );
  report.checks.push(
    'Browser preview/confirm installs actual package; installed item is excluded with correct total'
  );
  await community('/skills/packages?id=' + remote.id, {
    token: ownerToken.token,
    body: { ...makeDraft('1.1.0'), idempotencyKey: `keeco-acceptance-${suffix}-update` },
    status: 201
  });
  await approve(remote.id);
  await page.goto(origin + '/market/skills?tab=installed');
  await page.getByRole('button', { name: '检查更新', exact: true }).click();
  await page.getByRole('button', { name: '更新到 1.1.0', exact: true }).click();
  await page.getByRole('button', { name: '获取 v1.1.0', exact: true }).click();
  await page.getByRole('button', { name: '确认安装', exact: true }).click();
  await page.getByText('；可在「已安装」中使用。', { exact: false }).waitFor();
  const upgraded = (await api('/api/v1/skills/hub/installed')).data.find(
    (item) => item.remoteAssetId === remote.id && item.version === '1.1.0'
  );
  assert.equal(upgraded.skill.id, installed.skill.id);
  assert.notEqual(upgraded.revisionId, installed.revisionId);
  const contribution = {
    sourceKey: 'community',
    skillId: upgraded.skill.id,
    revisionId: upgraded.revisionId,
    slug: `keeco-fork-${suffix}`,
    version: '1.0.0',
    changelog: 'Optimized in KeeCo',
    compatibility: makeDraft('1.0.0').compatibility
  };
  const approval = await api('/api/v1/linkee-community/authorize', {});
  const requestId = new URL(approval.url).searchParams.get('keeco');
  await community('/keeco/authorization/' + requestId, {
    token: contributor.access_token,
    body: { decision: 'approved' }
  });
  const linked = await api('/api/v1/linkee-community');
  assert.equal(linked.account.username, 'outsider');
  const preview = (await api('/api/v1/skills/hub/contributions', contribution)).data;
  assert.equal(preview.mode, 'fork');
  contribution.expectedPublisherId = preview.publisherId;
  const fork = (await api('/api/v1/skills/hub/contributions', { ...contribution, confirm: true }))
    .data;
  assert.equal(fork.reviewStatus, 'pending');
  assert.notEqual(fork.remoteAssetId, remote.id);
  const replay = (await api('/api/v1/skills/hub/contributions', { ...contribution, confirm: true }))
    .data;
  assert.equal(replay.remoteAssetId, fork.remoteAssetId);
  assert.equal(replay.replayed, true);
  await community('/capabilities/detail?id=' + fork.remoteAssetId, {
    role: 'community',
    status: 404
  });
  const source = await community('/capabilities/detail?id=' + remote.id, { role: 'community' });
  assert.equal(source.forkCount, 1);
  const next = (
    await api('/api/v1/skills/hub/contributions', {
      ...contribution,
      version: '1.1.0',
      confirm: true
    })
  ).data;
  assert.equal(next.remoteAssetId, fork.remoteAssetId);
  assert.equal(next.mode, 'update');
  report.checks.push(
    'Community-authorized publication forks another owner, retries deduplicate, own next version reuses UUID, pending stays private'
  );
  await page.goto(origin + '/market/skills?view=community');
  await page.getByRole('button', { name: '发布到社区', exact: true }).click();
  const skillSelector = page.getByLabel('技能', { exact: true });
  await skillSelector.click();
  await page.locator('.ant-select-dropdown:visible').getByText(name, { exact: true }).click();
  await page.getByLabel('技能标识', { exact: true }).fill(`keeco-preview-${suffix}`);
  await page.getByLabel('版本', { exact: true }).fill('1.2.0');
  await page.setViewportSize({ width: 390, height: 844 });
  const select = async (label, option) => {
    await page.getByLabel(label, { exact: true }).click();
    await page.getByLabel(label, { exact: true }).fill(option);
    await page.locator('.ant-select-dropdown:visible').getByText(option, { exact: true }).click();
    await page.keyboard.press('Escape');
  };
  await select('支持平台', 'macOS');
  await select('客户端', '桌面端');
  await page.getByRole('button', { name: '预览', exact: true }).click();
  await page.getByRole('button', { name: '公开提交', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '提交成功' }).waitFor();
  await page.screenshot({ path: join(evidence, 'publish-mobile.png'), animations: 'disabled' });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    true
  );
  await page.keyboard.press('Tab');
  await page.goto(origin + '/market/skills?tab=installed');
  await page.getByRole('button', { name: '卸载', exact: true }).click();
  await page.getByText('尚未从技能来源安装任何技能；到「发现」获取。', { exact: false }).waitFor();
  assert.equal(
    (
      await api('/api/v1/skills/hub/search', {
        sourceKey: 'community',
        queryInfo: suffix,
        uninstalledOnly: true
      })
    ).data.total,
    1
  );
  await page.screenshot({ path: join(evidence, 'installed-mobile.png') });
  report.checks.push(
    '390px publication preview/submit, linked account confirms publication; uninstall returns skill to discovery'
  );
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error);
  process.exitCode = 1;
  if (page) {
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
    report.visibleDialogs = await page
      .getByRole('dialog')
      .allTextContents()
      .catch(() => []);
  }
} finally {
  await browser?.close();
  await host?.close();
  SkillHubClient.prototype.rawFetch = previousFetch;
  await rm(directory, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}

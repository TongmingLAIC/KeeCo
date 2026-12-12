// Real desktop and APIs with disposable SQLite, attachments, cookie, profile and keychain.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { electronBinary } from '../lib/electron-binary.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from 'playwright';
import { allocateLoopbackPort } from '../../apps/desktop/dist/config-bootstrap.js';
const root = await mkdtemp(join(tmpdir(), 'keeco-asset-localization-'));
const data = join(root, 'data');
const evidence = resolve('.local/asset-localization-acceptance');
const report = {
  isolated: true,
  installedPackage: false,
  checks: [],
  pageErrors: [],
  passed: false,
  cleaned: false
};
let host, page;
try {
  await mkdir(data, { recursive: true });
  await mkdir(evidence, { recursive: true });
  const port = await allocateLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const config = (await readFile('apps/desktop/resources/config.desktop.yaml', 'utf8'))
    .replaceAll('{{port}}', String(port))
    .replaceAll('{{dataRoot}}', data)
    .replace('cookieName: keeco_desktop', 'cookieName: keeco_asset_localization_acceptance');
  await writeFile(
    join(data, 'config.yaml'),
    config + '\ndev:\n  ui:\n    upstream: http://127.0.0.1:5173\n',
    { mode: 0o600 }
  );
  const launch = () =>
    _electron.launch({
      executablePath: electronBinary(),
      args: [
        resolve('apps/desktop'),
        `--user-data-dir=${join(root, 'browser')}`,
        '--data-root',
        data,
        '--node-binary',
        process.execPath,
        '--no-tray',
        '--acceptance',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
      ],
      env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '' },
      timeout: 60000
    });
  const open = async () => {
    host = await launch();
    page = await host.firstWindow();
    page.setDefaultTimeout(20000);
    page.on('pageerror', (error) => report.pageErrors.push(String(error)));
    page.on('dialog', async (dialog) => {
      (report.dialogs ??= []).push(dialog.type());
      await dialog.accept();
    });
    await Promise.race([
      page.waitForURL((url) => url.origin === origin && !url.pathname.includes('startup'), {
        timeout: 60000
      }),
      page
        .locator('[data-startup-recovery]')
        .waitFor({ timeout: 60000 })
        .then(() => {
          throw new Error('Isolated backend failed to start');
        })
    ]);
    await page.locator('nav').first().waitFor({ state: 'visible', timeout: 60000 });
    await host.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 940));
  };
  const chooseLanguage = async (label, option) => {
    const control = page.getByRole('combobox', { name: label, exact: true });
    await control.click();
    const id = await control.getAttribute('aria-controls');
    const options = page
      .locator(`[id="${id}"]`)
      .locator('xpath=ancestor::div[contains(@class, "ant-select-dropdown")][1]')
      .locator('.ant-select-item-option-content');
    assert.deepEqual(await options.allTextContents(), ['简体中文', 'English']);
    await options.filter({ hasText: new RegExp(`^${option}$`) }).click();
  };
  await open();
  const headers = {
    origin,
    'X-KeeCo-Client-App': 'app',
    'X-KeeCo-Credential-Audience': 'management'
  };
  const api = async (method, path, body) => {
    const response = await page.request.fetch(origin + path, {
      method,
      headers,
      ...(body ? { data: body } : {})
    });
    assert.ok(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`);
    return response.json();
  };
  const metadataI18n = {
    defaultLocale: 'zh-CN',
    translations: {
      'zh-CN': { name: '原生智能体验收' },
      en: { name: 'Native i18n agent', summary: 'Preserve hidden key' },
      fr: { name: 'Agent français' }
    }
  };
  const conversation = {
    greeting: 'Standard greeting',
    suggestedQuestions: ['Standard question'],
    followUp: { enabled: true, instruction: 'Preserve follow-up' },
    i18n: {
      defaultLocale: 'zh-CN',
      translations: {
        'zh-CN': { greeting: '中文欢迎语', 'suggestedQuestions.0': '中文推荐问题' },
        en: { greeting: 'Welcome in English', 'suggestedQuestions.0': 'English suggestion' },
        fr: { greeting: 'Bonjour' }
      }
    }
  };
  const spec = await page.evaluate(
    async (factoryPath) => {
      const { createRunnableAgentSpec } = await import(factoryPath);
      return createRunnableAgentSpec({
        key: 'native-i18n',
        name: 'native-i18n',
        goal: 'Help with authorized work',
        sandbox: false,
        modelId: 'pending-model',
        modelCatalogId: 'pending-catalog',
        modelRevisionDigest: `sha256:${'a'.repeat(64)}`
      });
    },
    `/@fs/${resolve('packages/plugins/src/modules/authoring/client/agentWorkflow/model/agentDraftFactory.ts')}`
  );
  spec.conversation = conversation;
  const agent = await api('POST', '/api/v1/agents', {
    name: 'native-i18n',
    i18n: metadataI18n,
    spec
  });
  let agentDraft = await api('GET', `/api/v1/agents/draft?agentId=${agent.id}`);
  assert.deepEqual(agentDraft.spec.metadata.i18n, metadataI18n);
  await page.goto(origin + `/market/agent?id=${agent.id}`);
  await page.getByLabel('显示名称 · English', { exact: true }).fill('Edited native agent');
  await page.getByLabel('欢迎语 · English', { exact: true }).fill('Edited welcome');
  await page.getByLabel('欢迎语 · 标准字段', { exact: true }).fill('Edited standard greeting');
  const savedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().includes('/api/v1/agents/draft/update')
  );
  await page.getByRole('button', { name: '保存', exact: true }).first().click();
  assert.equal((await savedResponse).status(), 200);
  agentDraft = await api('GET', `/api/v1/agents/draft?agentId=${agent.id}`);
  assert.equal(agentDraft.spec.metadata.name, 'native-i18n');
  assert.equal(agentDraft.spec.metadata.i18n.translations.en.name, 'Edited native agent');
  assert.equal(agentDraft.spec.metadata.i18n.translations.en.summary, 'Preserve hidden key');
  assert.equal(agentDraft.spec.metadata.i18n.translations.fr.name, 'Agent français');
  assert.equal(agentDraft.spec.conversation.greeting, 'Edited standard greeting');
  assert.equal(agentDraft.spec.conversation.i18n.translations.en.greeting, 'Edited welcome');
  assert.equal(agentDraft.spec.conversation.i18n.translations.fr.greeting, 'Bonjour');
  assert.deepEqual(agentDraft.spec.conversation.followUp, conversation.followUp);
  await page.getByText('已保存', { exact: true }).waitFor();
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  assert.equal(
    await page.getByLabel('显示名称 · English', { exact: true }).inputValue(),
    'Edited native agent'
  );
  assert.equal(
    await page.getByLabel('欢迎语 · English', { exact: true }).inputValue(),
    'Edited welcome'
  );
  report.checks.push(
    'Native agent: root i18n HTTP create → real configuration editor → SQLite save → reload preserves standards, all locales, hidden keys and conversation'
  );

  // A deterministic native definition validates publication without calling a model or external service.
  const published = await api('POST', '/api/v1/agents', {
    name: 'published-i18n',
    i18n: metadataI18n,
    spec: {
      apiVersion: 'agent.tlaic.io/v1alpha1',
      kind: 'Agent',
      metadata: { key: 'published-i18n', name: 'published-i18n' },
      conversation,
      instructions: { system: 'Help with authorized work.' },
      executionRequirements: {
        deploymentTarget: 'platform',
        networkPolicy: 'isolated',
        sandboxProvider: ''
      },
      graph: { nodes: [], controlEdges: [] },
      triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
    }
  });
  const built = await api('POST', `/api/v1/agents/candidates/build?agentId=${published.id}`, {
    expectedDraftVersion: 1,
    idempotencyKey: 'i18n-publication',
    source: { kind: 'native', version: 'native/v1', native: {} }
  });
  const candidateQuery = `agentId=${published.id}&candidateId=${built.candidate.id}`;
  const admission = await api(
    'POST',
    `/api/v1/agents/candidates/admission-decisions?${candidateQuery}`,
    {}
  );
  const release = await api('POST', `/api/v1/agents/releases?agentId=${published.id}`, {
    revisionId: admission.revision.id,
    channel: 'stable'
  });
  await api('POST', '/api/v1/agent-installations', {
    agentId: published.id,
    releaseId: release.id
  });
  const installed = (await api('GET', '/api/self/v1/agent-center/agents')).data.find(
    (row) => row.id === published.id
  );
  assert.deepEqual(installed.conversation.i18n, conversation.i18n);
  await page.goto(origin + `/market/agents/launch/${published.id}`, {
    waitUntil: 'domcontentloaded'
  });
  await page.getByText('中文欢迎语', { exact: true }).waitFor();
  await page.getByRole('button', { name: '中文推荐问题', exact: true }).waitFor();
  report.checks.push(
    'Native build → validations → admission → release → installation → agent-center retains conversation translations'
  );
  await page.goto(origin + '/settings');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  const created = await page.request.post(origin + '/api/v1/skill', {
    headers: { origin, 'X-KeeCo-Client-App': 'app', 'X-KeeCo-Credential-Audience': 'management' },
    data: {
      key: 'acceptance.localized',
      name: 'catalog-check',
      description: 'Standard catalog description',
      i18n: {
        defaultLocale: 'zh-CN',
        translations: {
          'zh-CN': { name: '双语目录验收', description: '核对双语内容' },
          en: { name: 'Bilingual catalog check', description: 'Verify bilingual content' }
        }
      },
      instruction: 'Read and verify authorized files.'
    }
  });
  assert.equal(created.status(), 201, await created.text());
  const skill = await created.json();
  await page.goto(origin + '/market/skills');
  await page.getByText('双语目录验收', { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'catalog-zh.png') });
  await page.goto(origin + '/settings');
  await chooseLanguage('界面语言', 'English');
  await page.goto(origin + `/market/agents/launch/${published.id}`, {
    waitUntil: 'domcontentloaded'
  });
  await page.getByText('Welcome in English', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'English suggestion', exact: true }).waitFor();
  report.checks.push(
    'Published agent conversation renders its Chinese and English greeting and suggested question in the shared session'
  );
  await page.goto(origin + '/market/skills');
  await page.getByText('Bilingual catalog check', { exact: true }).waitFor();

  report.checks.push(
    'Two language choices; owned and newly created assets render in the selected language'
  );
  await page.goto(origin + `/market/skill?id=${skill.id}`);
  await page.getByRole('button', { name: 'Edit names and descriptions', exact: true }).click();
  await page.getByLabel('Display name · English', { exact: true }).fill('Updated bilingual skill');
  await page.getByRole('button', { name: 'OK', exact: true }).click();
  await page.getByText('Updated bilingual skill', { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, 'detail-en.png') });
  const after = await page.request.get(origin + `/api/v1/skill/detail?id=${skill.id}`);
  const saved = await after.json();
  assert.equal(saved.name, 'catalog-check');
  assert.equal(saved.i18n.translations['zh-CN'].name, '双语目录验收');
  assert.equal(saved.i18n.translations.en.name, 'Updated bilingual skill');
  for (const field of ['nameZh', 'nameEn', 'descriptionZh', 'descriptionEn', 'originalText'])
    assert.equal(Object.hasOwn(saved, field), false);
  assert.equal(saved.latestRevisionId, skill.latestRevisionId);
  report.checks.push(
    'Shared editor saves English changes, preserves Chinese fields and does not rewrite the published revision'
  );
  const updateTranslations = async (translations) => {
    const result = await page.request.post(origin + `/api/v1/skill/profile?id=${skill.id}`, {
      headers: { origin, 'X-KeeCo-Client-App': 'app', 'X-KeeCo-Credential-Audience': 'management' },
      data: { i18n: { defaultLocale: 'zh-CN', translations } }
    });
    assert.equal(result.status(), 200, await result.text());
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  };
  await updateTranslations({ en: { name: ' ', description: '' } });
  await page.getByText('双语目录验收', { exact: true }).waitFor();
  await updateTranslations({ 'zh-CN': { name: '', description: '' } });
  await page.getByText('catalog-check', { exact: true }).waitFor();
  report.checks.push(
    'Blank client translations fall back to configured locale, then to unchanged standard fields'
  );
  await updateTranslations({
    'zh-CN': { name: '双语目录验收', description: '核对双语内容' },
    en: { name: 'Updated bilingual skill', description: 'Verify bilingual content' }
  });
  await host.close();
  host = undefined;
  await open();
  await page.goto(origin + '/settings');
  await page.getByRole('combobox', { name: 'Interface language', exact: true }).waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), 'en-US');
  await page.goto(origin + `/market/skill?id=${skill.id}`);
  await page.getByText('Updated bilingual skill', { exact: true }).waitFor();
  await page.goto(origin + '/settings');
  await chooseLanguage('Interface language', '简体中文');
  await page.goto(origin + `/market/skill?id=${skill.id}`);
  await page.getByText('双语目录验收', { exact: true }).waitFor();
  report.checks.push(
    'Full desktop restart restores language and asset edits; switching back restores the Chinese presentation'
  );
  await page.goto(origin + `/market/agent?id=${agent.id}`);
  assert.equal(
    await page.getByLabel('显示名称 · English', { exact: true }).inputValue(),
    'Edited native agent'
  );
  assert.equal(
    await page.getByLabel('欢迎语 · English', { exact: true }).inputValue(),
    'Edited welcome'
  );
  const restored = await api('GET', `/api/v1/agents/draft?agentId=${agent.id}`);
  assert.deepEqual(restored.spec.metadata.i18n, agentDraft.spec.metadata.i18n);
  assert.deepEqual(restored.spec.conversation, agentDraft.spec.conversation);
  report.checks.push(
    'Desktop restart restores the complete native agent draft and conversation dictionary'
  );
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.error = error.stack;
  await readFile(join(data, 'logs/backend.log'), 'utf8')
    .then((log) => writeFile(join(evidence, 'backend-failure.log'), log))
    .catch(() => {});
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await host?.close();
  await rm(root, { recursive: true, force: true });
  const name = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
  const removed = spawnSync('security', ['delete-generic-password', '-s', `${name} Safe Storage`]);
  report.cleaned = removed.status === 0 || removed.status === 44;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}

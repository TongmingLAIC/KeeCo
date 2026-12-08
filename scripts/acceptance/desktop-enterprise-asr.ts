// Installed app -> isolated enterprise -> ASR simulator. No shared business data or real keys.
import { desktopOwner } from './desktop-owner.mjs';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron, type ElectronApplication } from 'playwright';
import { AsrEventQueue } from '@keeco/asr';
import { newEntityId } from '@keeco/ids';
import { SecretsBox } from '@keeco/secrets';
import {
  ModelCatalogService,
  ProviderCredentialResolver,
  ProviderProbe,
  TenantScopeModelAccessPolicy,
  SqlModelCatalogStore
} from '@keeco/model-gateway';
import { accountCookie, accountWorld } from '../../tests/helpers/account-world.js';
import { postgresEngine } from '@keeco/storage';

const args = process.argv.slice(2);
const option = (key: string) => {
  const index = args.indexOf(key);
  assert.ok(index >= 0 && args[index + 1], `Missing ${key}`);
  return resolve(args[index + 1]!);
};
const app = option('--app');
const evidence = option('--evidence');
const root = await mkdtemp(join(tmpdir(), 'keeco-installed-speech-'));
const data = join(root, 'data');
const cleanup: (() => Promise<unknown>)[] = [];
let desktop: ElectronApplication | undefined;
let backendPid: number | undefined;
const report = {
  installed: true,
  isolated: true,
  protocolSimulator: true,
  realProviderTested: false,
  checks: [] as string[],
  bytes: 0,
  upstreamModels: [] as string[],
  cleaned: false,
  failure: ''
};
async function until<T>(fn: () => Promise<T>, timeout = 60000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error('Installed enterprise ASR timed out');
}
try {
  await mkdir(evidence, { recursive: true });
  const masterKey = randomBytes(32).toString('base64');
  const cloud = await accountWorld(
    cleanup,
    'installed_speech',
    { secrets: { masterKey } },
    {
      speechModelDial: async (config) => {
        report.upstreamModels.push(config.model ?? '');
        const queue = new AsrEventQueue();
        let sent = false;
        return {
          sendAudio: async (pcm) => {
            report.bytes += pcm.byteLength;
            if (!sent) {
              sent = true;
              queue.push({ kind: 'final', text: '安装版已经通过企业完成语音转写。' });
            }
          },
          finish: async () => {
            queue.push({ kind: 'final', text: '停止录音后的尾句已保存。' });
            queue.push({ kind: 'ended' });
            queue.end();
          },
          events: () => queue.iterator(),
          close: async () => queue.end()
        };
      }
    }
  );
  const cloudOrigin = await cloud.app.listen({ host: '127.0.0.1', port: 0 });
  const registered = await cloud.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'installed-asr@example.test', password: 'isolated-desktop-voice-123' }
  });
  assert.equal(registered.statusCode, 201);
  const accountId = registered.json().accountId;
  const tenantId = newEntityId(),
    userId = newEntityId();
  await cloud.pool.query(
    "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'安装包语音验收','organization','active')",
    [tenantId]
  );
  await cloud.pool.query(
    `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at)
     VALUES($1,$2,'installed-asr@example.test','ASR acceptance','active','["member"]','!',now(),now())`,
    [userId, tenantId]
  );
  await cloud.pool.query(
    'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
    [userId, accountId, tenantId]
  );
  await cloud.pool.query(
    "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='member'",
    [userId]
  );
  const store = new SqlModelCatalogStore(postgresEngine(cloud.pool, { detached: true }), {
    preferences: { owner: 'account' }
  });
  const credentials = new ProviderCredentialResolver(new SecretsBox({ masterKey }));
  const catalog = new ModelCatalogService(
    store,
    credentials,
    new ProviderProbe({ store, credentials }),
    new TenantScopeModelAccessPolicy(store)
  );
  const admin = { tenantId, userId, admin: true, managementScope: 'platform' as const };
  const provider = await catalog.createProvider(admin, {
    providerKey: 'bailian-asr',
    name: '企业百炼语音',
    baseUrl: 'https://speech.example',
    apiKey: 'isolated-server-only-key'
  });
  const models = [
    ['fun-asr-realtime', 'Fun-ASR 实时语音识别'],
    ['fun-asr-realtime-2026-02-28', 'Fun-ASR 实时语音识别（2026-02-28）'],
    ['qwen-audio-3.0-asr-flash-streaming', 'Qwen-Audio 3.0 ASR Flash Streaming']
  ];
  for (const [modelId, displayName] of models) {
    const model = await catalog.createModel(admin, {
      providerId: provider.id,
      modelId: modelId!,
      upstreamModelId: modelId!,
      name: displayName!,
      protocol: 'dashscope.asr.realtime',
      modelTypes: ['audio']
    });
    await catalog.createGrant(admin, {
      modelCatalogId: model.id,
      scope: 'tenant',
      subjectId: tenantId
    });
  }
  const issued = await cloud.app.inject({
    method: 'POST',
    url: '/api/v1/account/device-access',
    headers: {
      cookie: accountCookie(registered),
      origin: cloudOrigin,
      host: new URL(cloudOrigin).host
    }
  });
  assert.equal(issued.statusCode, 200);
  const audio = join(root, 'speech.wav');
  const generated = spawnSync('say', [
    '-v',
    'Tingting',
    '--data-format=LEI16@16000',
    '-o',
    audio,
    '今天测试安装版本的企业语音识别。'
  ]);
  assert.equal(generated.status, 0);
  desktop = await _electron.launch({
    executablePath: join(app, 'Contents/MacOS/KeeCo'),
    args: [
      `--user-data-dir=${join(root, 'browser')}`,
      '--data-root',
      data,
      '--no-tray',
      '--acceptance',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${audio}`,
      '--disable-features=AudioServiceSandbox'
    ],
    env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '', ELECTRON_RUN_AS_NODE: '' },
    timeout: 60000
  });
  const status = await until(async () => {
    const value = await readFile(join(data, 'run/desktop-status.json'), 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (value?.backend.phase === 'failed') throw new Error(JSON.stringify(value.backend.lastError));
    return value?.backend.phase === 'ready' ? value : null;
  });
  assert.equal(status.app.packaged, true);
  backendPid = status.backend.pid;
  const origin = status.backend.origin;
  const page = await desktop.firstWindow();
  const { cookie: ownerCookie } = await desktopOwner(page, origin, 'keeco_desktop_acceptance');
  const cookie = ownerCookie.name + '=' + ownerCookie.value;
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin, cookie, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
    return response.json();
  };
  const before = await request('/api/self/v1/asr-preference');
  await request('/api/v1/account/connection/connect', {
    authorizationCode: issued.json().authorizationCode,
    confirmAccountId: accountId
  });
  const available = await request('/api/self/v1/asr-models');
  assert.equal(available.models.length, 3);
  assert.ok(!JSON.stringify(available).includes('isolated-server-only-key'));
  assert.deepEqual(await request('/api/self/v1/asr-preference'), before);
  report.checks.push('installed_device_connect_three_models_no_client_key_or_personal_override');
  page.setDefaultTimeout(60000);
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const skipSetup = page.getByRole('button', { name: '先看看工作台', exact: true });
  await skipSetup.click({ timeout: 30000 });
  await skipSetup.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '语音与会议', exact: true }).click();
  await page.getByRole('menuitem', { name: '会议模式', exact: true }).click();
  const settingsButton = page.getByRole('button', { name: '会议设置', exact: true });
  await settingsButton.click();
  const settings = page.getByRole('dialog', { name: '会议设置', exact: true });
  const select = settings.getByRole('combobox', { name: '转写模型', exact: true });
  await select.click();
  const popup = page.locator('.ant-select-dropdown:visible');
  await popup.getByRole('button', { name: '刷新转写模型', exact: true }).click();
  for (const [, name] of models) await popup.getByText(name!, { exact: true }).waitFor();
  const selected =
    available.models.find((m: { name: string }) => m.name === models[0]![1]) ?? available.models[0];
  await popup.getByText(selected.name, { exact: true }).click();
  if (await popup.isVisible()) {
    await select.focus();
    await page.keyboard.press('Escape');
  }
  await popup.waitFor({ state: 'hidden' });
  assert.equal(
    await settings.locator('.sess-meeting-model-choice .ant-select-content').innerText(),
    selected.name
  );
  await settings.getByRole('switch', { name: '会后跟进', exact: true }).focus();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '开始录音并整理', exact: true }).click();
  await page
    .getByText('安装版已经通过企业完成语音转写。', { exact: true })
    .first()
    .waitFor({ timeout: 30000 });
  assert.ok(report.bytes > 0);
  await page.screenshot({ path: join(evidence, 'enterprise-transcription.png') });
  report.checks.push('installed_renderer_audio_worklet_enterprise_relay_transcript');
  await page.getByRole('button', { name: '结束会议', exact: true }).click();
  await page.getByText('会议已结束', { exact: true }).waitFor({ timeout: 20000 });
  const sessionId = new URL(page.url()).pathname.split('/').at(-1);
  const record = await until(async () => {
    const meeting = (await request(`/api/v1/sessions/${sessionId}/meeting`)).meeting;
    return meeting.audioIds.length === 1 ? meeting : null;
  });
  assert.ok(record.sources.some((s: { text: string }) => s.text === '停止录音后的尾句已保存。'));
  assert.equal(record.audioIds.length, 1);
  await until(async () => page.getByRole('button', { name: '继续录音', exact: true }).isEnabled());
  await settingsButton.click();
  await until(async () => select.isEnabled());
  await settings.getByRole('switch', { name: '会后跟进', exact: true }).focus();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  // The saved-record assertions above precede explicit confirmation of a reload.
  // Electron may retain a beforeunload guard for the final renderer update.
  page.on('dialog', async (dialog) => {
    if (dialog.type() === 'beforeunload') await dialog.accept();
    else await dialog.dismiss();
  });
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await settingsButton.click();
  await select.waitFor();
  assert.equal(
    await settings.locator('.sess-meeting-model-choice .ant-select-content').innerText(),
    selected.name
  );
  await settings.getByRole('switch', { name: '会后跟进', exact: true }).focus();
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  report.checks.push('installed_tail_audio_attachment_and_selection_persisted');
  await cloud.pool.query(
    'DELETE FROM identity_account_memberships WHERE account_id=$1 AND tenant_id=$2',
    [accountId, tenantId]
  );
  assert.deepEqual((await request('/api/self/v1/asr-models')).models, []);
  assert.deepEqual(await request('/api/self/v1/asr-preference'), before);
  report.checks.push('membership_exit_removes_models_personal_settings_preserved');
} catch (error) {
  report.failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
  const page = desktop?.windows()[0];
  if (page) {
    await page.screenshot({ path: join(evidence, 'failure.png') }).catch(() => undefined);
    await writeFile(
      join(evidence, 'failure-page.txt'),
      await page
        .locator('body')
        .innerText()
        .catch(() => '')
    );
  }
  process.exitCode = 1;
} finally {
  await desktop?.close();
  if (backendPid) assert.throws(() => process.kill(backendPid!, 0), 'Backend leaked');
  for (const close of cleanup.reverse()) await close();
  await rm(root, { recursive: true, force: true });
  const name = `KeeCo Acceptance ${createHash('sha256').update(data).digest('hex').slice(0, 16)}`;
  const cleaned = spawnSync('security', ['delete-generic-password', '-s', `${name} Safe Storage`]);
  assert.ok(cleaned.status === 0 || cleaned.status === 44);
  report.cleaned = true;
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
}

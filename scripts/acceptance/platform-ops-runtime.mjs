/* 平台「运行与运维 · 实例与运行时」隔离浏览器验收（2026-11-09）。
 * 一次性 schema + 独立附件目录 + 独立 cookie + 当前工作区 npm run build:client 产物；
 * 覆盖：正常采集（含 Docker 容器）、指标不可读（无采样窗口 / 采集失败保留）、
 * 宿主能力不可用（暂不可用子页 / Docker 停止）、刷新恢复。
 * 断网/失败路径通过浏览器层中断 ops 请求模拟传输故障，不伪造任何数据。 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { createServer } from 'node:net';
import { chromium } from 'playwright';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { buildApp } from '../../apps/api/dist/app.js';
import { consoleFixture } from '../../tests/helpers/console-plugins.ts';

await access(resolve('dist/client/index.html'));
const loaded = await loadConfig('.local/test-database.yaml');
assert(loaded.database, 'Independent TEST database required');
const schema = `ops_page_${randomBytes(8).toString('hex')}`;
const connection = new URL(loaded.database.connectionString);
connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
const database = { ...loaded.database, connectionString: connection.toString(), schema };
const pool = createPool(database, () => {});
const directory = await mkdtemp(join(tmpdir(), 'keeco-ops-page-'));
const evidence = resolve(process.env.OPS_PAGE_EVIDENCE ?? '.local/ops-runtime-acceptance');
const report = {
  isolated: true,
  checks: [],
  failures: [],
  pageErrors: [],
  consoleErrors: [],
  screenshots: [],
  cleaned: false,
  dockerAtStart: null,
  passed: false
};
let app,
  browser,
  page,
  dockerReady = false,
  run = null,
  containerName = `keeco-ops-acceptance-${schema}`;
const check = (name) => {
  report.checks.push(name);
  console.log('PASS:', name);
};
const snap = async (page, name, fullPage = true) => {
  await page.screenshot({
    path: resolve(evidence, name + '.png'),
    fullPage,
    animations: 'disabled'
  });
  report.screenshots.push(name + '.png');
};
try {
  await migrate(pool, resolve('migrations'), schema);
  const consoles = await consoleFixture(directory, ['platform-console']);
  await mkdir(evidence, { recursive: true });
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const cookieName = `ops_page_${schema}`;
  const config = configSchema.parse({
    consolePlugins: consoles.config,
    database,
    artifacts: { directory },
    server: { host: '127.0.0.1', port },
    identity: { cookieName },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' }
  });
  app = (await buildApp(config)).app;
  await app.listen({ host: '127.0.0.1', port });

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  page = await context.newPage();
  page.setDefaultTimeout(25_000);
  page.on('pageerror', (error) => report.pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') report.consoleErrors.push(message.text());
  });

  // 平台管理员：注册账号 + 显式 system_admin 成员关系 + 平台管理会话（tenantId ''）
  const email = `ops-page-${schema}@example.test`;
  const password = randomBytes(24).toString('base64url');
  const register = await context.request.post(origin + '/api/v1/auth/register', {
    data: { email, password, displayName: '运维页验收管理员' }
  });
  const registerBody = await register.text();
  assert.equal(register.status(), 201, registerBody);
  const accountId = JSON.parse(registerBody).accountId;
  assert.ok(accountId, 'register returned accountId');
  // 平台范围成员：tenant_id 为空串（与 management-entry 隔离验收一致）
  const memberId = newEntityId();
  await pool.query(
    `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,'',$2,'运维页验收管理员','active','["system_admin"]','!',now(),now())`,
    [memberId, `member-ops@${schema}.test`]
  );
  await pool.query(
    "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='system_admin' AND NOT deleted",
    [memberId]
  );
  await pool.query(
    "INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,'')",
    [memberId, accountId]
  );
  await consoles.install(pool, '');
  const management = await context.request.post(origin + '/api/v1/auth/management-session', {
    headers: { origin },
    data: { password, tenantId: '' }
  });
  assert.ok([200, 201].includes(management.status()), await management.text());
  // APIRequestContext 对 SameSite=Strict 管理凭据不可靠，显式同步到浏览器 Cookie 存储
  const managementCookies = [].concat(management.headers()['set-cookie'] ?? []);
  assert.ok(managementCookies.length > 0, 'management cookie issued');
  for (const entry of managementCookies) {
    const [pair] = entry.split(';');
    const equals = pair.indexOf('=');
    await context.addCookies([
      {
        name: pair.slice(0, equals),
        value: pair.slice(equals + 1),
        url: origin,
        httpOnly: true,
        sameSite: 'Strict'
      }
    ]);
  }
  const api = async (path) => {
    const response = await page.request.get(origin + path, {
      headers: { origin, 'x-keeco-credential-audience': 'management' }
    });
    return { status: response.status(), body: await response.json() };
  };

  // 真实容器来源：Docker 可用时启动一次性 redis 容器（无 compose 标签 → 独立服务项）
  const { promisify } = await import('node:util');
  run = promisify((await import('node:child_process')).execFile);
  try {
    await run('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 8_000 });
    dockerReady = true;
  } catch {
    dockerReady = false;
  }
  if (dockerReady) {
    try {
      await run(
        'docker',
        [
          'run',
          '-d',
          '--name',
          containerName,
          'redis:7-alpine',
          'redis-server',
          '--save',
          '',
          '--appendonly',
          'no'
        ],
        { timeout: 180_000 }
      );
      report.checks.push('disposable redis container started');
    } catch (error) {
      console.log('NOTE: redis container unavailable:', String(error).slice(0, 120));
      dockerReady = false;
    }
  }

  const sessionProbe = await api('/api/center/v1/ops/service-monitor');
  assert.equal(sessionProbe.status, 200, 'platform session must read service-monitor');

  // ---- 场景 0：匿名请求被拒（权限边界） ----
  const anonymous = await fetch(origin + '/api/center/v1/ops/service-monitor');
  assert.equal(anonymous.status, 401, 'anonymous ops read must be denied');
  check('匿名读取 service-monitor 返回 401');

  // ---- 场景 1：正常采集 ----
  await page.goto(origin + '/platform/instances', { waitUntil: 'domcontentloaded' });
  await page.getByText('服务清单更新于', { exact: false }).waitFor();
  await page.getByRole('button', { name: /node/ }).waitFor();
  check('页面加载并显示服务清单');
  const serviceItem = (keyword) =>
    page.locator('.instances-left-item', { hasText: keyword }).first();
  await serviceItem('node').getByText('采集正常').waitFor({ timeout: 20_000 });
  // 共享测试库可能偶发抖动：采集状态在下一轮采样（15s）自动恢复
  const postgresItem = serviceItem('postgres');
  try {
    await postgresItem.getByText('采集正常').waitFor({ timeout: 40_000 });
  } catch (error) {
    console.log('POSTGRES STATUS TEXT:', await postgresItem.innerText());
    throw error;
  }
  check('node / postgres 服务显示采集正常（含瞬态异常自动恢复）');
  // 宿主元数据（真实字段）
  await page.getByRole('button', { name: /node/ }).click();
  await page.getByText('主机名', { exact: false }).waitFor();
  for (const label of ['主机名', '系统', 'CPU / 内存', '开机时长', '部署服务']) {
    assert.ok(await page.getByText(label, { exact: false }).first().isVisible(), '字段 ' + label);
  }
  check('宿主元数据卡显示真实字段');
  // 指标卡：首轮即有内存/负载；等待第二轮采样出现 CPU 与曲线
  await page.getByText('主要指标').waitFor();
  await page.getByText('更多指标').waitFor();
  await page.getByText('采样至', { exact: false }).first().waitFor();
  check('主要指标 / 更多指标分区与采样时间');
  await page.waitForTimeout(16_000); // 第二轮采样（15s 间隔）
  await page.getByRole('button', { name: '刷新' }).click();
  const cpuCard = page.locator('.instances-monitor-card', { hasText: 'CPU 使用率' });
  await page
    .locator('.instances-monitor-card', { hasText: 'CPU 使用率' })
    .locator('.instances-monitor-value')
    .filter({ hasText: /\d/ })
    .waitFor({ timeout: 20_000 });
  const cpuValue = await cpuCard.locator('.instances-monitor-value').innerText();
  assert.match(cpuValue.trim(), /^\d+(\.\d+)?%$/, 'CPU 均值应为真实百分比，实际 ' + cpuValue);
  check('第二轮采样后 CPU 使用率显示真实均值 ' + cpuValue.trim());
  await snap(page, 'normal-collection-1440');

  // 指标放大：均值 vs 最新采样
  await page.locator('.instances-monitor-card', { hasText: 'CPU 使用率' }).click();
  await page.getByText('最新采样 ·', { exact: false }).waitFor();
  assert.ok(await page.getByText('最新采样', { exact: true }).first().isVisible());
  await snap(page, 'metric-modal');
  await page.keyboard.press('Escape');
  await page.getByText('主要指标').waitFor();
  check('指标放大弹窗区分均值与最新采样，Esc 关闭');

  // 服务切换保留时间范围（切换到 postgres，范围档位不重置）
  await page.getByRole('button', { name: /postgres/ }).click();
  await page.getByText('数据库版本', { exact: false }).waitFor();
  assert.ok(await page.getByText('连接数', { exact: false }).first().isVisible());
  check('切换 postgres 后显示数据库元数据与连接数指标');
  await snap(page, 'postgres-view-1440');

  // Docker 容器（若本机 Docker 可用）
  // Docker 发现可能有冷启动；等待至多 40s 让容器目录出现
  let monitor = await api('/api/center/v1/ops/service-monitor');
  assert.equal(monitor.status, 200);
  if (!monitor.body.docker?.available && dockerReady) {
    for (let attempt = 0; attempt < 8 && !monitor.body.docker?.available; attempt += 1) {
      await page.waitForTimeout(5_000);
      monitor = await api('/api/center/v1/ops/service-monitor');
      console.log('DOCKER POLL', attempt, JSON.stringify(monitor.body.docker));
    }
  }
  report.dockerAtStart = monitor.body.docker;
  if (monitor.body.docker?.available) {
    const containers = monitor.body.services.filter((service) =>
      service.id.startsWith('container:')
    );
    assert.ok(containers.length > 0, '应发现 Docker 容器服务');
    const containerName = containers[0].name;
    await page.getByRole('button', { name: new RegExp(containerName) }).click();
    await page.getByText('容器名', { exact: false }).waitFor();
    assert.ok(await page.getByText('镜像', { exact: false }).first().isVisible());
    check('Docker 容器服务显示容器元数据（' + containerName + '）');
    await snap(page, 'container-view-1440');
  } else {
    console.log('NOTE: Docker 不可用，容器场景改由场景 3 覆盖不可用状态');
  }

  // 窄屏 390
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + '/platform/instances', { waitUntil: 'domcontentloaded' });
  await page.getByText('服务清单更新于', { exact: false }).waitFor();
  await snap(page, 'normal-collection-390');
  check('390 窄屏布局');

  // ---- 场景 2：指标不可读（无采样窗口 + 首次加载失败） ----
  const past = Math.floor(Date.now() / 1000) - 86400 * 2;
  await page.setViewportSize({ width: 1440, height: 960 });
  // 2a：早于采样起点的 API 窗口必须为空，不补零、不伪造
  const pastWindow = await api(
    '/api/center/v1/ops/metrics-range?service=node&from=' + (past - 3600) + '&to=' + past
  );
  assert.equal(pastWindow.status, 200);
  const seriesValues = Object.values(pastWindow.body.series ?? {});
  assert.ok(
    seriesValues.every((points) => Array.isArray(points) && points.length === 0),
    '历史窗口所有序列应为空: ' + JSON.stringify(pastWindow.body.series)
  );
  check('早于采样起点的窗口返回空序列（API 不伪造数据）');
  // 2b：首次指标加载失败 → 指标加载失败 + 重试；恢复后继续采样。
  // 切换到尚未加载过的服务触发首次加载；读恢复机制先重试约 30 秒（跨服务重启自愈），
  // 持续故障才呈现错误。
  await page.getByText('CPU 使用率').first().waitFor({ timeout: 20_000 });
  await page.route('**/api/center/v1/ops/metrics-range*', (route) => route.abort());
  const freshService =
    monitor.body.services.find((item) => item.id.startsWith('container:')) ??
    monitor.body.services.find((item) => item.id === 'api');
  assert.ok(freshService, '需要至少一个未加载过的服务');
  await page.getByRole('button', { name: new RegExp(freshService.name) }).click();
  await page.getByText('指标加载失败', { exact: true }).waitFor({ timeout: 48_000 });
  assert.ok(await page.getByRole('button', { name: '重试' }).first().isVisible());
  check('指标首次加载失败显示错误与重试，不显示伪造曲线');
  await snap(page, 'metrics-load-failure');
  await page.unroute('**/api/center/v1/ops/metrics-range*');
  await page.getByRole('button', { name: '重试' }).first().click();
  await page.getByText('CPU 使用率').first().waitFor({ timeout: 20_000 });
  check('重试后指标恢复显示');

  // ---- 场景 3：宿主能力不可用 ----
  for (const [path, title] of [
    ['sandboxes', 'Sandbox 治理'],
    ['capacity', '容量与调度'],
    ['observability', '可观测与告警'],
    ['runtime-events', '运行事件追踪']
  ]) {
    await page.goto(origin + '/center/' + path, { waitUntil: 'domcontentloaded' });
    await page.getByText('暂不可用', { exact: true }).waitFor();
    assert.ok(
      await page.getByRole('link', { name: '返回首页' }).isVisible(),
      path + ' 直接打开可返回首页'
    );
    assert.ok(
      await page.getByRole('link', { name: '查看实例与运行时' }).isVisible(),
      path + ' 查看实例与运行时'
    );
    check(title + ' 显示暂不可用与返回入口');
  }
  await page.getByRole('link', { name: '查看实例与运行时' }).click();
  await page.getByText('服务清单更新于', { exact: false }).waitFor();
  check('查看实例与运行时跳回运行时页');
  await page.goBack();
  await page.getByText('暂不可用', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).pathname, '/center/runtime-events');
  check('浏览器返回后恢复原运行事件页面');
  await snap(page, 'capability-unavailable');

  if (!report.dockerAtStart?.available) {
    // Docker 一开始就不可用：直接验证真实状态
    await page.goto(origin + '/platform/instances', { waitUntil: 'domcontentloaded' });
    await page.getByText('服务清单更新于', { exact: false }).waitFor({ timeout: 20_000 });
    await page.getByRole('button', { name: /node/ }).click();
    await page
      .getByText('未获取到（Docker 不可达或无 compose 容器）', {
        exact: false
      })
      .waitFor();
    check('Docker 不可用时部署服务如实显示未获取到（真实状态）');
    await snap(page, 'docker-unavailable');
  }

  // ---- 场景 4：刷新恢复（传输失败保留旧数据，恢复后继续采样） ----
  await page.goto(origin + '/platform/instances', { waitUntil: 'domcontentloaded' });
  await page.getByText('CPU 使用率').waitFor();
  await page.waitForTimeout(16_000); // 确保 CPU 曲线已有数据
  const cpuBefore = await page
    .locator('.instances-monitor-card', { hasText: 'CPU 使用率' })
    .locator('.instances-monitor-value')
    .innerText();
  let blocking = true;
  await page.route('**/api/center/v1/ops/**', (route) => {
    if (blocking) return route.abort();
    return route.continue();
  });
  await page.getByRole('button', { name: '刷新' }).click();
  // 读恢复机制先重试约 30 秒，持续故障才呈现错误
  await page.getByText('刷新失败，已保留上次服务清单', { exact: false }).waitFor({
    timeout: 50_000
  });
  assert.ok(
    await page.getByText('刷新失败，保留原曲线。', { exact: false }).isVisible(),
    '指标刷新失败提示'
  );
  const cpuDuring = await page
    .locator('.instances-monitor-card', { hasText: 'CPU 使用率' })
    .locator('.instances-monitor-value')
    .innerText();
  assert.equal(
    cpuDuring.trim(),
    cpuBefore.trim(),
    '刷新失败期间应保留原均值（' + cpuBefore.trim() + '）'
  );
  check('刷新失败保留服务清单与原曲线，标注上次成功采样');
  await snap(page, 'refresh-failure-keeps-data');
  blocking = false;
  await page.getByRole('button', { name: '刷新' }).click();
  await page.getByText('刷新失败，已保留上次服务清单', { exact: false }).waitFor({
    state: 'hidden',
    timeout: 30_000
  });
  await page.getByText('刷新失败，保留原曲线。', { exact: false }).waitFor({
    state: 'hidden',
    timeout: 30_000
  });
  check('网络恢复后刷新成功，失败提示消失');
  await snap(page, 'refresh-recovered');

  report.passed = report.failures.length === 0 && report.pageErrors.length === 0;
} catch (error) {
  try {
    await page?.screenshot({ path: resolve(evidence, 'failure-state.png'), fullPage: true });
  } catch {
    // 尽力留证，不掩盖原始失败
  }
  report.failures.push(error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  try {
    if (dockerReady) await run('docker', ['rm', '-f', containerName], { timeout: 15_000 });
  } catch {
    // 仅清理本次创建的容器
  }
  try {
    await browser?.close();
  } catch {
    // 浏览器可能未启动
  }
  try {
    await app?.close();
  } catch {
    // 应用可能未启动
  }
  try {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
    await rm(directory, { recursive: true, force: true });
    report.cleaned = true;
  } catch {
    // 清理失败不掩盖验收结果
  }
  await writeFile(resolve(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(
    JSON.stringify(
      { passed: report.passed, checks: report.checks.length, failures: report.failures.length },
      null,
      2
    )
  );
  if (report.failures.length > 0) {
    console.error('FAILURES:\n' + report.failures.join('\n---\n'));
    process.exitCode = 1;
  }
}

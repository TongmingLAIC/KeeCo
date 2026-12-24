/* global window, document */
import assert from 'node:assert/strict';
import { URLSearchParams } from 'node:url';
import { EventEmitter } from 'node:events';
import { AgendaNotifications } from '../../apps/desktop/src/agenda-notifications.ts';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/src/local-entry.ts';
import { allocateLoopbackPort } from '../../apps/desktop/src/config-bootstrap.ts';
import { caldavFixture } from '../../tests/fixtures/agenda-caldav.ts';

const output = resolve('.local/meeting-agenda-acceptance');
await mkdir(output, { recursive: true });
const data = await mkdtemp(join(tmpdir(), 'keeco-agenda-acceptance-'));
const fixture = await mkdtemp(resolve('.local/agenda-ui-'));
const require = createRequire(resolve('src/client/package.json'));
const { createServer } = await import(require.resolve('vite'));
const react = (await import(require.resolve('@vitejs/plugin-react'))).default;
let accountId;
const cookieName = 'keeco_agenda_acceptance';
const uiPort = await allocateLoopbackPort();
const uiOrigin = `http://127.0.0.1:${uiPort}`;
const apiPort = await allocateLoopbackPort();
const apiOrigin = `http://127.0.0.1:${apiPort}`;
let cookieValue;
const report = {
  passed: false,
  cleaned: false,
  checks: [],
  errors: [],
  limits: [
    'Real native project overview, plugin page and local API in an isolated database. Session navigation is captured by a test callback; OS notification show/click is an explicit test adapter. No real OS delivery, recording, provider authorization or cross-app notification capture.',
    'Native EventKit authorization/read results use an explicit calendar adapter; real system calendars are not accessed. No external meeting is opened and no daily business data is accessed.'
  ]
};
let runtime, app, vite, browser, page;
// Explicit supplier fixture: the production API, OAuth state, encrypted store and connector remain real.
// No provider request in this acceptance process may leave for the network.
const originalFetch = globalThis.fetch;
const feishuCalls = [];
const googleCalls = [];
let googleCancelled = false;
const outlookCalls = [];
let outlookCancelled = false;
const dingtalkCalls = [];
let dingtalkCancelled = false;
const caldavNow = new Date();
const caldavFixtures = {
  wecom: caldavFixture('https://caldav.wecom.work', '企业微信同步例会', () => caldavNow),
  'tencent-meeting': caldavFixture(
    'https://cal.meeting.tencent.com',
    '腾讯会议同步例会',
    () => caldavNow
  )
};
globalThis.fetch = async (input, init) => {
  const target = new URL(typeof input === 'string' ? input : (input.url ?? input.toString()));
  if (target.origin === 'https://caldav.wecom.work')
    return caldavFixtures.wecom.fetcher(input, init);
  if (target.origin === 'https://cal.meeting.tencent.com')
    return caldavFixtures['tencent-meeting'].fetcher(input, init);
  if (target.origin === 'https://api.dingtalk.com') {
    dingtalkCalls.push(target.pathname);
    if (target.pathname === '/v1.0/oauth2/userAccessToken') {
      const body = JSON.parse(init.body);
      assert.equal(body.grantType, 'authorization_code');
      assert.equal(body.code, 'dingtalk-acceptance-code');
      assert.ok(!('code_verifier' in body));
      return Response.json({
        accessToken: 'dingtalk-acceptance-access',
        refreshToken: 'dingtalk-acceptance-refresh',
        expireIn: 3600
      });
    }
    assert.equal(init.headers['x-acs-dingtalk-access-token'], 'dingtalk-acceptance-access');
    if (target.pathname === '/v1.0/contact/users/me')
      return Response.json({
        openId: 'dingtalk-acceptance-user',
        unionId: 'dingtalk-acceptance-union',
        nick: '我的钉钉账号'
      });
    if (target.pathname === '/v1.0/calendar/me/calendars/primary/eventsview') {
      assert.equal(target.searchParams.get('maxResults'), '1');
      return Response.json({ events: [], nextToken: null });
    }
    if (target.pathname === '/v1.0/calendar/users/dingtalk-acceptance-union/calendars')
      return Response.json({
        response: {
          calendars: [
            {
              id: 'dingtalk-primary-id',
              summary: '我的钉钉日历',
              type: 'primary',
              privilege: 'owner'
            },
            {
              id: 'dingtalk-shared-calendar',
              summary: '钉钉项目日历',
              type: 'shared',
              privilege: 'reader'
            },
            {
              id: 'dingtalk-subscribed-calendar',
              summary: '钉钉订阅日历',
              type: 'subscribed',
              privilege: 'reader'
            },
            {
              id: 'dingtalk-busy-calendar',
              summary: '仅闲忙日历',
              type: 'shared',
              privilege: 'free_busy_reader'
            }
          ]
        }
      });
    if (
      target.pathname ===
      '/v1.0/calendar/users/dingtalk-acceptance-union/calendars/dingtalk-shared-calendar/eventsview'
    ) {
      assert.equal(target.searchParams.get('maxResults'), '100');
      return Response.json({
        events: [
          dingtalkCancelled
            ? { id: 'dingtalk-acceptance-instance', status: 'cancelled' }
            : {
                id: 'dingtalk-acceptance-instance',
                summary: '钉钉同步例会',
                status: 'confirmed',
                start: { dateTime: new Date(Date.now() + 120000).toISOString() },
                end: { dateTime: new Date(Date.now() + 3600000).toISOString() },
                onlineMeetingInfo: { url: 'https://meeting.dingtalk.com/j/isolated-acceptance' }
              }
        ],
        nextToken: null
      });
    }
    throw new Error('Unrecognized DingTalk request in isolated acceptance');
  }
  if (
    ['https://login.microsoftonline.com', 'https://graph.microsoft.com'].includes(target.origin)
  ) {
    outlookCalls.push(target.pathname);
    if (
      target.origin === 'https://login.microsoftonline.com' &&
      target.pathname === '/common/oauth2/v2.0/token'
    )
      return Response.json({
        access_token: 'outlook-acceptance-access',
        refresh_token: 'outlook-acceptance-refresh',
        expires_in: 3600,
        scope: 'openid profile Calendars.Read'
      });
    if (target.pathname === '/oidc/userinfo')
      return Response.json({ sub: 'outlook-acceptance-user', name: '我的 Microsoft 账号' });
    assert.match(init.headers.Prefer, /ImmutableId/);
    if (target.pathname === '/v1.0/me/calendars')
      return Response.json({
        value: [{ id: 'outlook-acceptance-calendar', name: '我的 Outlook 日历' }]
      });
    if (target.pathname === '/v1.0/me/calendars/outlook-acceptance-calendar/calendarView')
      return Response.json({
        value: [
          outlookCancelled
            ? { id: 'outlook-acceptance-instance', isCancelled: true }
            : {
                id: 'outlook-acceptance-instance',
                subject: 'Outlook 同步例会',
                isCancelled: false,
                type: 'occurrence',
                start: {
                  dateTime: new Date(Date.now() + 120000).toISOString().replace('Z', ''),
                  timeZone: 'UTC'
                },
                end: {
                  dateTime: new Date(Date.now() + 3600000).toISOString().replace('Z', ''),
                  timeZone: 'UTC'
                },
                onlineMeeting: {
                  joinUrl: 'https://teams.microsoft.com/l/meetup-join/isolated-acceptance/0'
                }
              }
        ]
      });
    throw new Error('Unrecognized Outlook request in isolated acceptance');
  }
  if (
    [
      'https://oauth2.googleapis.com',
      'https://openidconnect.googleapis.com',
      'https://www.googleapis.com'
    ].includes(target.origin)
  ) {
    googleCalls.push(target.pathname);
    if (target.origin === 'https://oauth2.googleapis.com' && target.pathname === '/token')
      return Response.json({
        access_token: 'google-acceptance-access',
        refresh_token: 'google-acceptance-refresh',
        expires_in: 3600,
        scope: 'openid email https://www.googleapis.com/auth/calendar.readonly'
      });
    if (
      target.origin === 'https://openidconnect.googleapis.com' &&
      target.pathname === '/v1/userinfo'
    )
      return Response.json({
        sub: 'google-acceptance-user',
        email: 'google-calendar@example.test',
        email_verified: true
      });
    if (target.pathname === '/calendar/v3/users/me/calendarList')
      return Response.json({
        kind: 'calendar#calendarList',
        items: [
          { id: 'google-acceptance-calendar', summary: '我的 Google 日历', accessRole: 'owner' }
        ]
      });
    if (target.pathname === '/calendar/v3/calendars/google-acceptance-calendar/events')
      return Response.json({
        kind: 'calendar#events',
        accessRole: 'owner',
        items: [
          googleCancelled
            ? { id: 'google-acceptance-instance', status: 'cancelled' }
            : {
                id: 'google-acceptance-instance',
                summary: 'Google 同步例会',
                status: 'confirmed',
                start: { dateTime: new Date(Date.now() + 120000).toISOString() },
                end: { dateTime: new Date(Date.now() + 3600000).toISOString() },
                hangoutLink: 'https://meet.google.com/abc-defg-hij'
              }
        ]
      });
    throw new Error('Unrecognized Google request in isolated acceptance');
  }
  if (target.origin !== 'https://open.feishu.cn') return originalFetch(input, init);
  feishuCalls.push(target.pathname);
  if (target.pathname.endsWith('/oauth/token'))
    return Response.json({
      code: 0,
      access_token: 'acceptance-access',
      refresh_token: 'acceptance-refresh',
      expires_in: 3600,
      refresh_token_expires_in: 86400,
      scope: 'calendar:calendar:readonly offline_access'
    });
  if (target.pathname.endsWith('/user_info'))
    return Response.json({
      code: 0,
      data: {
        open_id: 'acceptance-feishu-user',
        tenant_key: 'acceptance-feishu-tenant',
        name: '我的飞书'
      }
    });
  if (target.pathname.endsWith('/instance_view'))
    return Response.json({
      code: 0,
      data: {
        items: [
          {
            event_id: 'acceptance-feishu-instance',
            summary: '飞书同步例会',
            status: 'confirmed',
            start_time: { timestamp: String(Math.floor(Date.now() / 1000) + 120) },
            end_time: { timestamp: String(Math.floor(Date.now() / 1000) + 3600) },
            vchat: { meeting_url: 'https://meet.google.com/abc-defg-hij' }
          }
        ]
      }
    });
  if (target.pathname === '/open-apis/calendar/v4/calendars')
    return Response.json({
      code: 0,
      data: {
        calendar_list: [
          {
            calendar_id: 'acceptance-feishu-calendar',
            summary: '飞书工作日历',
            type: 'primary',
            role: 'owner'
          }
        ],
        has_more: false
      }
    });
  throw new Error('Unrecognized supplier request in isolated acceptance');
};
report.limits.push(
  'Feishu OAuth/token/identity/calendar HTTP responses are explicit fixtures. Actual app registration, consent and supplier data are not verified.'
);
report.limits.push(
  'Google OAuth, identity and calendar responses use explicit fixtures; no real Google app credentials, account consent or data were used.'
);
report.limits.push(
  'Microsoft OAuth, UserInfo and Graph calendar responses use explicit fixtures; no real Microsoft app registration, account consent or mailbox data were used.'
);
report.limits.push(
  'DingTalk delegated OAuth, identity, primary/shared/subscribed calendar listing and shared-calendar event responses use explicit fixtures; no real app consent or DingTalk data was used.'
);
report.limits.push(
  'WeCom and Tencent Meeting CalDAV discovery and expanded events use explicit HTTP fixtures. No real synchronization password or provider calendar was accessed.'
);
let calendarPermission = 'not-determined';
const calendarEvents = [];
const systemCalendarList = [
  { id: 'acceptance-calendar', title: '我的系统日历', account: '隔离日历适配' }
];
let notificationTarget;
const nativeNotifications = [];
const native = new AgendaNotifications({
  supported: () => true,
  create: () => {
    const notification = new EventEmitter();
    notification.show = () => notification.emit('show');
    notification.close = () => {};
    nativeNotifications.push(notification);
    return notification;
  },
  open: (eventId) => {
    notificationTarget = eventId;
  }
});
try {
  const hostKey = randomBytes(32);
  runtime = await startPersonalLocal(
    configSchema.parse({
      server: { port: apiPort },
      identity: { mode: 'local-default', localOrigin: apiOrigin, cookieName },
      personal: { dataRoot: join(data, 'data') },
      artifacts: { directory: join(data, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      hostKey: {
        id: 'isolated-agenda-key',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated-agenda-key', key: hostKey }),
        historical: async () => null,
        close: async () => {},
        openMeetingUrl: async () => {
          throw new Error('This navigation-only acceptance must not launch a meeting');
        },
        syncAgendaReminders: async (batch) => native.sync(batch),
        systemCalendar: async (request) => {
          if (request.action === 'authorize') calendarPermission = 'granted';
          if (calendarPermission !== 'granted') return { permission: calendarPermission };
          return request.action === 'read'
            ? { permission: 'granted', events: calendarEvents }
            : { permission: 'granted', calendars: systemCalendarList };
        }
      }
    }
  );
  app = runtime.app;
  const bootstrap = await runtime.accounts.localDefault({
    ip: '127.0.0.1',
    userAgent: 'isolated-agenda-browser'
  });
  cookieValue = bootstrap.login.token;
  const headers = {
    host: `127.0.0.1:${apiPort}`,
    origin: apiOrigin,
    cookie: `${cookieName}=${cookieValue}`
  };
  const opened = await app.inject({
    method: 'POST',
    url: '/api/v1/meeting-agenda',
    headers,
    payload: { action: 'open-project' }
  });
  assert.equal(opened.statusCode, 200, opened.body);
  const projectId = opened.json().projectId;
  accountId = bootstrap.login.principal.authentication.accountId;
  const service = runtime.runtime.context.meetingAgenda;
  const address = apiOrigin;
  const client = resolve('src/client');
  const entry = join(fixture, 'entry.tsx');
  const pluginPage = resolve('packages/plugins/src/modules/meeting-agenda/client/page.tsx');
  await writeFile(
    entry,
    `import React from 'react'; import {createRoot} from 'react-dom/client'; import {MemoryRouter} from 'react-router-dom'; import {ProjectOverview} from ${JSON.stringify(resolve('src/client/app/plugins/projects/ProjectViews.tsx'))}; import Page from ${JSON.stringify(pluginPage)}; import ${JSON.stringify(resolve('packages/plugins/src/modules/meeting-agenda/client/agenda.css'))}; const active=()=>{}; createRoot(document.getElementById('root')).render(<MemoryRouter initialEntries={['/session?project=${projectId}']}><ProjectOverview projectId="${projectId}" onAvailability={active} contribution={{key:'agenda',label:'日程',content:<Page embedded focusEventId={new URLSearchParams(window.location.search).get('agendaEvent')??undefined} assertActive={active} onRecord={id=>{window.__agendaSession=id;}} onOpenSession={id=>{window.__agendaSession=id;}}/>}}/></MemoryRouter>);`
  );
  const html = `<html><head><meta charset="utf-8"><style>body{margin:0;font-family:system-ui}*{box-sizing:border-box}</style></head><body><div id="root"></div><script type="module" src="/@fs/${entry}"></script></body></html>`;
  vite = await createServer({
    configFile: false,
    root: client,
    cacheDir: join(fixture, 'cache'),
    plugins: [
      react(),
      {
        name: 'isolated-meeting-agenda',
        configureServer(server) {
          server.middlewares.use('/__agenda', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await server.transformIndexHtml('/__agenda', html));
          });
        }
      }
    ],
    optimizeDeps: { entries: [entry] },
    resolve: {
      dedupe: ['react', 'react-dom'],
      alias: [
        { find: /^@keeco\/components\/(.+)$/, replacement: `${client}/components/$1` },
        ...[
          'api',
          'auth',
          'branding',
          'domain',
          'hooks',
          'sandbox',
          'shell',
          'telemetry',
          'theme'
        ].map((name) => ({
          find: new RegExp(`^@keeco/shared/${name}$`),
          replacement: `${client}/shared/${name}/index.ts`
        })),
        {
          find: '@keeco/shared/branding/provider',
          replacement: `${client}/shared/branding/provider/index.ts`
        },
        { find: /^@keeco\/shared\/(.+)$/, replacement: `${client}/shared/$1` }
      ]
    },
    server: {
      // The isolated run verifies the code loaded at startup; workspace edits must not reload the test page mid-flow.
      watch: null,
      host: '127.0.0.1',
      port: uiPort,
      strictPort: true,
      fs: { allow: [resolve('.')] },
      proxy: {
        '/api': {
          target: address,
          changeOrigin: true,
          configure(proxy) {
            proxy.on('proxyReq', (request, incoming) => {
              if (incoming.headers.origin === uiOrigin) request.setHeader('origin', apiOrigin);
            });
          }
        }
      }
    }
  });
  await vite.listen();
  const url = vite.resolvedUrls.local[0].replace(/\/$/, '');
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1300, height: 900 } });
  await context.addCookies([{ name: cookieName, value: cookieValue, url }]);
  page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  await page.goto(`${url}/__agenda`);
  await page.getByRole('heading', { name: '日程', exact: true }).waitFor();
  await page.getByRole('button', { name: '手动添加', exact: true }).click();
  const sourceForm = page.getByRole('dialog', { name: '添加日程来源' });
  await sourceForm.getByLabel('来源名称').fill('我的工作日历');
  await sourceForm.getByRole('button', { name: '添加', exact: true }).click();
  await sourceForm.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '整理邀请', exact: true }).click();
  const form = page.getByRole('dialog', { name: '整理会议邀请' });
  await form.getByLabel('会议主题').fill('产品方案评审');
  await form
    .getByLabel('邀请内容')
    .fill('讨论本周产品方案。加入会议：https://meeting.tencent.com/s/example');
  await form.getByRole('button', { name: '保存日程', exact: true }).click();
  await form.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '产品方案评审' }).waitFor();
  assert.match(await page.getByRole('region', { name: '日程安排' }).innerText(), /时间待确认/);
  const first = (await service.snapshot(accountId)).events[0];
  assert.equal(first.evidence, 'manual');
  assert.equal(first.joinUrl, 'https://meeting.tencent.com/s/example');
  report.checks.push(
    'Plugin-owned source and invitation forms persist real API data; unknown time is not fabricated'
  );
  await page.getByRole('button', { name: '项目概览', exact: true }).waitFor();
  assert.equal(await page.getByRole('tab', { name: '日程', exact: true }).count(), 0);
  await page.getByRole('button', { name: '打开会议', exact: true }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: '打开会议并开启会议记录', exact: true })
    .click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => Boolean(window.__agendaSession));
  const sessionId = await page.evaluate(() => window.__agendaSession);
  const linked = await app.inject({ url: `/api/v1/projects/${projectId}/sessions`, headers });
  assert.deepEqual(
    linked.json().sessions.map((item) => item.id),
    [sessionId]
  );
  await page.getByRole('button', { name: '打开会议', exact: true }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: '打开会议并开启会议记录', exact: true })
    .click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal((await service.snapshot(accountId)).events[0].meetingBinding.sessionId, sessionId);
  await page.screenshot({ path: join(output, 'project.png') });
  report.checks.push(
    'Plugin agenda is the native project default tab; meeting creation binds one shared session to that project and repeats reuse it'
  );
  await service.ingest(
    accountId,
    first.sourceId,
    {
      externalId: first.externalId,
      title: first.title,
      joinUrl: first.joinUrl,
      startsAt: new Date(Date.now() + 60_000).toISOString(),
      endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      revisionAt: new Date().toISOString()
    },
    'manual'
  );
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  const reminders = page.getByRole('region', { name: '会议提醒' });
  await reminders.waitFor();
  await page.screenshot({ path: join(output, 'agenda.png') });
  const notificationDeadline = Date.now() + 25_000;
  while (!nativeNotifications.length && Date.now() < notificationDeadline)
    await new Promise((resolve) => setTimeout(resolve, 250));
  assert.ok(nativeNotifications.length, 'the live plugin reminder pump must send the due event');
  nativeNotifications[0].emit('click');
  assert.equal(notificationTarget, first.id);
  await page.goto(`${url}/__agenda?agendaEvent=${encodeURIComponent(notificationTarget)}`);
  const notificationCard = page.getByRole('dialog', { name: first.title });
  await notificationCard.waitFor();
  await notificationCard.evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => {}))
    )
  );
  await page.screenshot({ path: join(output, 'notification-card.png'), animations: 'disabled' });
  await notificationCard.getByRole('button', { name: '打开会议并开启会议记录' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => Boolean(window.__agendaSession));
  assert.equal(await page.evaluate(() => window.__agendaSession), sessionId);
  report.checks.push(
    'Live Cordis reminder pump reaches native adapter; simulated native click opens the plugin card and reuses the native project meeting session'
  );
  await page.goto(`${url}/__agenda`);
  await reminders.waitFor();
  await reminders.getByRole('button', { name: '10 分钟后提醒' }).click();
  await reminders.waitFor({ state: 'hidden' });
  await page.reload();
  await page.getByRole('heading', { name: first.title }).waitFor();
  assert.equal(await reminders.count(), 0);
  report.checks.push(
    'Reschedule updates the same entity; upcoming reminder snooze survives a reload'
  );
  await page.getByRole('tab', { name: '日程来源' }).click();
  for (const name of ['飞书', '腾讯会议', '企业微信', '钉钉', 'Outlook', 'Google 日历'])
    await page.getByRole('heading', { name, exact: true }).waitFor();
  await page.getByRole('button', { name: '停用', exact: true }).click();
  await page.getByRole('button', { name: '启用', exact: true }).waitFor();
  await page.getByRole('tab', { name: '日程列表' }).click();
  assert.equal(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/meeting-agenda',
        headers,
        payload: { action: 'prepare-meeting', eventId: first.id }
      })
    ).statusCode,
    409
  );
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true
  );
  await page.screenshot({ path: join(output, 'narrow.png') });
  report.checks.push(
    'All six providers are visible without false connection claims; source disable blocks joining; narrow layout fits'
  );
  calendarEvents.push({
    externalId: 'native-calendar/instance',
    title: '系统同步例会',
    text: 'https://meet.google.com/abc-defg-hij',
    startsAt: new Date(Date.now() + 180000).toISOString(),
    endsAt: new Date(Date.now() + 3600000).toISOString(),
    revisionAt: new Date(Date.now() - 1000).toISOString(),
    allDay: false,
    status: 'scheduled'
  });
  await page.getByRole('tab', { name: '日程来源' }).click();
  await page.getByRole('button', { name: '连接日历', exact: true }).click();
  const calendarDialog = page.getByRole('dialog', { name: '系统日历', exact: true });
  await calendarDialog.waitFor();
  assert.equal(calendarPermission, 'not-determined');
  await calendarDialog.getByRole('button', { name: '授权读取日历' }).click();
  await calendarDialog.getByText('我的系统日历', { exact: true }).waitFor();
  await calendarDialog.evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => {}))
    )
  );
  await page.screenshot({ path: join(output, 'system-calendar.png'), animations: 'disabled' });
  await calendarDialog.getByRole('button', { name: '连接', exact: true }).click();
  await calendarDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '系统同步例会', exact: true }).waitFor();
  const automatic = (await service.snapshot(accountId)).events.find(
    (event) => event.evidence === 'calendar'
  );
  assert.ok(automatic && !automatic.calendarMissing);
  await page
    .getByRole('region', { name: '会议提醒' })
    .getByRole('button', { name: '打开会议', exact: true })
    .click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: '打开会议并开启会议记录', exact: true })
    .click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => Boolean(window.__agendaSession));
  const automaticSession = (await service.snapshot(accountId)).events.find(
    (event) => event.id === automatic.id
  ).meetingBinding.sessionId;
  const projectSessions = await app.inject({
    method: 'GET',
    url: `/api/v1/projects/${projectId}/sessions`,
    headers
  });
  assert.ok(projectSessions.json().sessions.some((item) => item.id === automaticSession));
  calendarEvents.length = 0;
  await page.getByRole('button', { name: '同步', exact: true }).click();
  await page.getByRole('region', { name: '会议提醒' }).waitFor({ state: 'hidden' });
  assert.equal(
    (await service.snapshot(accountId)).events.find((event) => event.id === automatic.id)
      .calendarMissing,
    true
  );
  report.checks.push(
    'Explicit native calendar permission fixture, selected calendar sync, project meeting session and missing-event reminder withdrawal'
  );
  // Isolated provider fixture provisioning; users only see the authorization flow.
  await service.feishu.configure(accountId, {
    clientId: 'cli_acceptance',
    clientSecret: 'isolated-app-secret'
  });
  await page.getByRole('button', { name: '连接飞书', exact: true }).click();
  const feishuDialog = page.getByRole('dialog', { name: '飞书日历', exact: true });
  assert.equal(await feishuDialog.getByRole('textbox').count(), 0);
  await feishuDialog.getByRole('button', { name: '连接飞书', exact: true }).click();
  const authorizationLink = feishuDialog.getByRole('link', { name: '前往飞书授权' });
  await authorizationLink.waitFor();
  const authorization = new URL(await authorizationLink.getAttribute('href'));
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(feishuCalls.length, 0, 'configuration and begin must not contact the supplier');
  const callbackUrl = new URL(authorization.searchParams.get('redirect_uri'));
  callbackUrl.search = new URLSearchParams({
    state: authorization.searchParams.get('state'),
    code: 'isolated-authorization-code'
  }).toString();
  // External browser has no KeeCo session cookie. The one-time state is the callback authority.
  const callback = await app.inject({
    url: callbackUrl.pathname + callbackUrl.search,
    headers: { host: `127.0.0.1:${apiPort}` }
  });
  assert.equal(callback.statusCode, 200, callback.body);
  await feishuDialog.getByRole('button', { name: '选择日历', exact: true }).click();
  await feishuDialog.getByText('飞书工作日历', { exact: true }).waitFor();
  await feishuDialog.evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => {}))
    )
  );
  await page.screenshot({ path: join(output, 'feishu-calendar.png'), animations: 'disabled' });
  await feishuDialog.getByRole('button', { name: '同步', exact: true }).click();
  await feishuDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '飞书同步例会', exact: true }).waitFor();
  await page
    .getByRole('region', { name: '会议提醒' })
    .getByRole('button', { name: '打开会议', exact: true })
    .click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: '打开会议并开启会议记录', exact: true })
    .click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const feishuEvent = (await service.snapshot(accountId)).events.find(
    (event) => event.title === '飞书同步例会'
  );
  assert.ok(feishuEvent?.meetingBinding?.sessionId);
  const allMeetings = (
    await app.inject({ url: `/api/v1/projects/${projectId}/sessions`, headers })
  ).json().sessions;
  assert.ok(allMeetings.some((item) => item.id === feishuEvent.meetingBinding.sessionId));
  await page.getByRole('button', { name: '连接飞书', exact: true }).click();
  await feishuDialog.getByRole('button', { name: '断开', exact: true }).click();
  assert.ok(!(await service.due(accountId)).some((event) => event.id === feishuEvent.id));
  await page.keyboard.press('Escape');
  report.checks.push(
    'Fixture-provisioned Feishu app, real plugin PKCE callback without app cookie, encrypted connection, selected calendar sync and shared project meeting; revoked connection withdraws reminders'
  );
  // Isolated provider fixture provisioning; users only see the authorization flow.
  await service.google.configure(accountId, {
    clientId: 'isolated-calendar.apps.googleusercontent.com',
    clientSecret: 'isolated-google-secret'
  });
  await page.getByRole('button', { name: '连接 Google', exact: true }).click();
  const googleDialog = page.getByRole('dialog', { name: 'Google日历', exact: true });
  assert.equal(await googleDialog.getByRole('textbox').count(), 0);
  await googleDialog.getByRole('button', { name: '连接Google', exact: true }).click();
  const googleLink = googleDialog.getByRole('link', { name: '前往Google授权' });
  await googleLink.waitFor();
  const googleAuthorization = new URL(await googleLink.getAttribute('href'));
  assert.equal(googleAuthorization.searchParams.get('access_type'), 'offline');
  assert.equal(googleAuthorization.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(googleCalls.length, 0);
  const googleCallback = new URL(googleAuthorization.searchParams.get('redirect_uri'));
  googleCallback.search = new URLSearchParams({
    state: googleAuthorization.searchParams.get('state'),
    code: 'google-acceptance-code'
  }).toString();
  const googleReply = await app.inject({
    url: googleCallback.pathname + googleCallback.search,
    headers: { host: `127.0.0.1:${apiPort}` }
  });
  assert.equal(googleReply.statusCode, 200, googleReply.body);
  await googleDialog.getByRole('button', { name: '选择日历', exact: true }).click();
  await googleDialog.getByText('我的 Google 日历', { exact: true }).waitFor();
  await googleDialog.evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => {}))
    )
  );
  await page.screenshot({ path: join(output, 'google-calendar.png'), animations: 'disabled' });
  await googleDialog.getByRole('button', { name: '同步', exact: true }).click();
  await googleDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'Google 同步例会', exact: true }).waitFor();
  await page
    .getByRole('region', { name: '会议提醒' })
    .getByRole('button', { name: '打开会议', exact: true })
    .click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: '打开会议并开启会议记录', exact: true })
    .click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const googleEvent = (await service.snapshot(accountId)).events.find(
    (event) => event.title === 'Google 同步例会'
  );
  assert.ok(googleEvent?.meetingBinding?.sessionId);
  const googleMeetings = (
    await app.inject({ url: `/api/v1/projects/${projectId}/sessions`, headers })
  ).json().sessions;
  assert.ok(googleMeetings.some((item) => item.id === googleEvent.meetingBinding.sessionId));
  googleCancelled = true;
  const googleSource = page
    .locator('article.meeting-agenda-source')
    .filter({ has: page.getByRole('heading', { name: 'Google 日历', exact: true }) });
  await googleSource.getByRole('button', { name: '同步', exact: true }).click();
  await page.getByRole('region', { name: '会议提醒' }).waitFor({ state: 'hidden' });
  const cancelledGoogle = (await service.snapshot(accountId)).events.find(
    (event) => event.id === googleEvent.id
  );
  assert.equal(cancelledGoogle.status, 'cancelled');
  assert.equal(cancelledGoogle.meetingBinding.sessionId, googleEvent.meetingBinding.sessionId);
  report.checks.push(
    'Google shared plugin dialog, offline PKCE callback, selected calendar, shared project meeting and ID-only cancellation preserve entity/session IDs and withdraw reminders'
  );
  // Isolated provider fixture provisioning; users only see the authorization flow.
  await service.outlook.configure(accountId, {
    clientId: '11111111-2222-4333-8444-555555555555',
    clientSecret: 'isolated-outlook-secret'
  });
  await page.getByRole('button', { name: '连接 Outlook', exact: true }).click();
  const outlookDialog = page.getByRole('dialog', { name: 'Outlook日历', exact: true });
  assert.equal(await outlookDialog.getByRole('textbox').count(), 0);
  await outlookDialog.getByRole('button', { name: '连接Outlook', exact: true }).click();
  const outlookLink = outlookDialog.getByRole('link', { name: '前往Outlook授权' });
  await outlookLink.waitFor();
  const outlookAuthorization = new URL(await outlookLink.getAttribute('href'));
  assert.equal(
    outlookAuthorization.origin + outlookAuthorization.pathname,
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize'
  );
  assert.ok(outlookAuthorization.searchParams.get('scope').includes('offline_access'));
  assert.equal(outlookAuthorization.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(outlookCalls.length, 0);
  const outlookCallback = new URL(outlookAuthorization.searchParams.get('redirect_uri'));
  outlookCallback.search = new URLSearchParams({
    state: outlookAuthorization.searchParams.get('state'),
    code: 'outlook-acceptance-code'
  }).toString();
  const outlookReply = await app.inject({
    url: outlookCallback.pathname + outlookCallback.search,
    headers: { host: `127.0.0.1:${apiPort}` }
  });
  assert.equal(outlookReply.statusCode, 200, outlookReply.body);
  await outlookDialog.getByRole('button', { name: '选择日历', exact: true }).click();
  await outlookDialog.getByText('我的 Outlook 日历', { exact: true }).waitFor();
  await outlookDialog.evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => {}))
    )
  );
  await page.screenshot({ path: join(output, 'outlook-calendar.png'), animations: 'disabled' });
  await outlookDialog.getByRole('button', { name: '同步', exact: true }).click();
  await outlookDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'Outlook 同步例会', exact: true }).waitFor();
  await page
    .getByRole('region', { name: '会议提醒' })
    .getByRole('button', { name: '打开会议', exact: true })
    .click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: '打开会议并开启会议记录', exact: true })
    .click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const outlookEvent = (await service.snapshot(accountId)).events.find(
    (event) => event.title === 'Outlook 同步例会'
  );
  assert.ok(outlookEvent?.meetingBinding?.sessionId);
  const outlookMeetings = (
    await app.inject({ url: `/api/v1/projects/${projectId}/sessions`, headers })
  ).json().sessions;
  assert.ok(outlookMeetings.some((item) => item.id === outlookEvent.meetingBinding.sessionId));
  outlookCancelled = true;
  const outlookSource = page
    .locator('article.meeting-agenda-source')
    .filter({ has: page.getByRole('heading', { name: 'Outlook', exact: true }) });
  await outlookSource.getByRole('button', { name: '同步', exact: true }).click();
  await page.getByRole('region', { name: '会议提醒' }).waitFor({ state: 'hidden' });
  const cancelledOutlook = (await service.snapshot(accountId)).events.find(
    (event) => event.id === outlookEvent.id
  );
  assert.equal(cancelledOutlook.status, 'cancelled');
  assert.equal(cancelledOutlook.meetingBinding.sessionId, outlookEvent.meetingBinding.sessionId);
  report.checks.push(
    'Outlook shared plugin dialog, offline PKCE callback, selected calendar, shared project meeting and ID-only cancellation preserve entity/session IDs and withdraw reminders'
  );
  // Isolated provider fixture provisioning; users only see the authorization flow.
  await service.dingtalk.configure(accountId, {
    clientId: 'dingisolatedapp',
    clientSecret: 'isolated-dingtalk-secret'
  });
  await page.getByRole('button', { name: '连接钉钉', exact: true }).click();
  const dingtalkDialog = page.getByRole('dialog', { name: '钉钉日历', exact: true });
  assert.equal(await dingtalkDialog.getByRole('textbox').count(), 0);
  await dingtalkDialog.getByRole('button', { name: '连接钉钉', exact: true }).click();
  const dingtalkLink = dingtalkDialog.getByRole('link', { name: '前往钉钉授权' });
  await dingtalkLink.waitFor();
  const dingtalkAuthorization = new URL(await dingtalkLink.getAttribute('href'));
  assert.equal(
    dingtalkAuthorization.origin + dingtalkAuthorization.pathname,
    'https://login.dingtalk.com/oauth2/auth'
  );
  assert.equal(dingtalkAuthorization.searchParams.get('scope'), 'openid');
  assert.equal(dingtalkAuthorization.searchParams.has('code_challenge_method'), false);
  assert.equal(dingtalkCalls.length, 0);
  const dingtalkCallback = new URL(dingtalkAuthorization.searchParams.get('redirect_uri'));
  dingtalkCallback.search = new URLSearchParams({
    state: dingtalkAuthorization.searchParams.get('state'),
    authCode: 'dingtalk-acceptance-code'
  }).toString();
  const dingtalkReply = await app.inject({
    url: dingtalkCallback.pathname + dingtalkCallback.search,
    headers: { host: `127.0.0.1:${apiPort}` }
  });
  assert.equal(dingtalkReply.statusCode, 200, dingtalkReply.body);
  await dingtalkDialog.getByRole('button', { name: '选择日历', exact: true }).click();
  await dingtalkDialog.getByText('我的钉钉日历', { exact: true }).waitFor();
  await dingtalkDialog.getByText('钉钉项目日历', { exact: true }).waitFor();
  await dingtalkDialog.getByText('钉钉订阅日历', { exact: true }).waitFor();
  assert.equal(await dingtalkDialog.getByText('仅闲忙日历', { exact: true }).count(), 0);
  await dingtalkDialog.evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => {}))
    )
  );
  await page.screenshot({ path: join(output, 'dingtalk-calendar.png'), animations: 'disabled' });
  await dingtalkDialog
    .locator('.meeting-agenda-source-row')
    .filter({ hasText: '钉钉项目日历' })
    .getByRole('button', { name: '同步', exact: true })
    .click();
  await dingtalkDialog.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: '钉钉同步例会', exact: true }).waitFor();
  await page
    .getByRole('region', { name: '会议提醒' })
    .getByRole('button', { name: '打开会议', exact: true })
    .click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: '打开会议并开启会议记录', exact: true })
    .click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const dingtalkEvent = (await service.snapshot(accountId)).events.find(
    (event) => event.title === '钉钉同步例会'
  );
  assert.ok(dingtalkEvent?.meetingBinding?.sessionId);
  const dingtalkMeetings = (
    await app.inject({ url: `/api/v1/projects/${projectId}/sessions`, headers })
  ).json().sessions;
  assert.ok(dingtalkMeetings.some((item) => item.id === dingtalkEvent.meetingBinding.sessionId));
  dingtalkCancelled = true;
  const dingtalkSource = page
    .locator('article.meeting-agenda-source')
    .filter({ has: page.getByRole('heading', { name: '钉钉', exact: true }) });
  await dingtalkSource.getByRole('button', { name: '同步', exact: true }).click();
  await page.getByRole('region', { name: '会议提醒' }).waitFor({ state: 'hidden' });
  const cancelled钉钉 = (await service.snapshot(accountId)).events.find(
    (event) => event.id === dingtalkEvent.id
  );
  assert.equal(cancelled钉钉.status, 'cancelled');
  assert.equal(cancelled钉钉.meetingBinding.sessionId, dingtalkEvent.meetingBinding.sessionId);
  report.checks.push(
    '钉钉 shared plugin dialog, documented authCode callback with state, selected calendar, shared project meeting and ID-only cancellation preserve entity/session IDs and withdraw reminders'
  );
  for (const [provider, label] of [
    ['wecom', '企业微信'],
    ['tencent-meeting', '腾讯会议']
  ]) {
    // Compatibility fixture for an already-connected account, not a new web authorization.
    await service[provider].connect(accountId, {
      username: 'calendar-user',
      password: 'isolated-calendar-password'
    });
    await page.getByRole('button', { name: `连接${label}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `${label}日历`, exact: true });
    assert.equal(await dialog.getByRole('textbox').count(), 0);
    await dialog.getByRole('button', { name: '选择日历', exact: true }).click();
    await dialog.getByText(`${label}同步例会`, { exact: true }).waitFor();
    await dialog.evaluate((element) =>
      Promise.all(
        element
          .getAnimations({ subtree: true })
          .map((animation) => animation.finished.catch(() => {}))
      )
    );
    await page.screenshot({
      path: join(output, `${provider}-calendar.png`),
      animations: 'disabled'
    });
    await dialog.getByRole('button', { name: '同步', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page
      .getByRole('region', { name: '会议提醒' })
      .getByRole('button', { name: '打开会议', exact: true })
      .click();
    await page
      .getByRole('dialog')
      .getByRole('button', { name: '打开会议并开启会议记录', exact: true })
      .click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    const event = (await service.snapshot(accountId)).events.find(
      (item) => item.title === `${label}同步例会` && item.meetingBinding
    );
    assert.ok(event?.meetingBinding?.sessionId);
    const meetings = (
      await app.inject({ url: `/api/v1/projects/${projectId}/sessions`, headers })
    ).json().sessions;
    assert.ok(meetings.some((item) => item.id === event.meetingBinding.sessionId));
    caldavFixtures[provider].state.cancelled = true;
    const source = page
      .locator('article.meeting-agenda-source')
      .filter({ has: page.getByRole('heading', { name: label, exact: true }) });
    await source.getByRole('button', { name: '同步', exact: true }).click();
    await page.getByRole('region', { name: '会议提醒' }).waitFor({ state: 'hidden' });
    const cancelled = (await service.snapshot(accountId)).events.find(
      (item) => item.id === event.id
    );
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.meetingBinding.sessionId, event.meetingBinding.sessionId);
    report.checks.push(
      `${label} existing CalDAV connection, no credential form, selected-calendar sync, shared project meeting and cancellation preserve association`
    );
  }
  const duplicateSources = await Promise.all(
    ['google', 'outlook'].map((provider) =>
      service.createSource(accountId, { provider, label: `多来源验收 ${provider}` })
    )
  );
  const duplicateInput = {
    externalId: 'isolated-cross-source-instance',
    title: '多来源同场例会',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    startsAt: new Date(Date.now() + 120000).toISOString(),
    endsAt: new Date(Date.now() + 3600000).toISOString(),
    revisionAt: new Date().toISOString()
  };
  const duplicateEvents = await Promise.all(
    duplicateSources.map((source) => service.ingest(accountId, source.id, duplicateInput, 'manual'))
  );
  const duplicateSessions = await Promise.all(
    duplicateEvents.map((event) => service.prepareMeeting(accountId, event.id))
  );
  assert.equal(duplicateSessions[0].sessionId, duplicateSessions[1].sessionId);
  const duplicateIds = new Set(duplicateEvents.map((event) => event.id));
  let duplicateReminderCount = 0;
  await service.syncReminders(accountId, async (batch) => {
    duplicateReminderCount = batch.reminders.filter((item) =>
      duplicateIds.has(item.eventId)
    ).length;
    return native.sync(batch);
  });
  assert.equal(duplicateReminderCount, 1);
  await page.goto(`${url}/__agenda?agendaEvent=${encodeURIComponent(duplicateEvents[1].id)}`);
  const duplicateCard = page.getByRole('dialog', { name: duplicateInput.title, exact: true });
  await duplicateCard.waitFor();
  await duplicateCard.getByRole('button', { name: '打开会议并开启会议记录', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => Boolean(window.__agendaSession));
  assert.equal(await page.evaluate(() => window.__agendaSession), duplicateSessions[0].sessionId);
  await page.goto(`${url}/__agenda`);
  const matchingCards = page
    .locator('article.meeting-agenda-card')
    .filter({ has: page.getByRole('heading', { name: duplicateInput.title, exact: true }) });
  await matchingCards.first().waitFor();
  assert.equal(await matchingCards.count(), 1);
  await page.screenshot({ path: join(output, 'cross-source.png'), animations: 'disabled' });
  await matchingCards.getByRole('button', { name: '10 分钟后提醒', exact: true }).click();
  await page.getByRole('region', { name: '会议提醒' }).waitFor({ state: 'hidden' });
  await service.ingest(
    accountId,
    duplicateSources[1].id,
    {
      ...duplicateInput,
      startsAt: new Date(Date.now() + 180000).toISOString(),
      revisionAt: new Date().toISOString()
    },
    'manual'
  );
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('article.meeting-agenda-card h3')].filter(
        (element) => element.textContent === '多来源同场例会'
      ).length === 2
  );
  const preserved = (await service.snapshot(accountId)).events.filter((event) =>
    duplicateIds.has(event.id)
  );
  assert.equal(preserved.length, 2);
  assert.equal(preserved.filter((event) => event.meetingBinding).length, 1);
  report.checks.push(
    'Exact cross-source occurrences display one card, route either reference to one native meeting, share one reminder and snooze, then separate on reschedule without merging source records'
  );
  systemCalendarList.push(
    { id: 'discovered-a', title: '发现日历一', account: '隔离日历适配' },
    { id: 'discovered-b', title: '发现日历二', account: '隔离日历适配' }
  );
  const sourceCount = (await service.snapshot(accountId)).sources.length;
  await page.getByRole('button', { name: '自动发现日历', exact: true }).click();
  const discoveryDialog = page.getByRole('dialog', { name: '连接日历', exact: true });
  await discoveryDialog.getByText('发现日历一', { exact: false }).waitFor();
  for (const box of await discoveryDialog.getByRole('checkbox').all())
    if (await box.isEnabled()) await box.uncheck();
  await discoveryDialog.getByRole('checkbox', { name: /发现日历一/ }).check();
  await discoveryDialog.getByRole('checkbox', { name: /发现日历二/ }).check();
  assert.equal(await discoveryDialog.getByLabel(/Client Secret|App Secret|同步密码/).count(), 0);
  await page.screenshot({ path: join(output, 'calendar-discovery.png'), animations: 'disabled' });
  await discoveryDialog.getByRole('button', { name: '连接所选（2）', exact: true }).click();
  await discoveryDialog.getByText('已添加 2 本日历，自动同步中', { exact: true }).waitFor();
  await discoveryDialog.getByRole('button', { name: '重新发现', exact: true }).click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('label.meeting-agenda-discovery-item')]
      .filter((label) => /发现日历[一二]/.test(label.textContent))
      .every((label) => label.querySelector('input')?.disabled)
  );
  const discoveredSources = (await service.snapshot(accountId)).sources;
  assert.equal(discoveredSources.length, sourceCount + 2);
  assert.equal(
    discoveredSources.filter((source) =>
      ['discovered-a', 'discovered-b'].includes(source.systemCalendarId)
    ).length,
    2
  );
  await page.goto(`${url}/__agenda`);
  report.checks.push(
    'Central discovery reuses authorized connectors, adds two selected system calendars in one batch without credential fields, and rediscovers persisted source IDs without duplicates'
  );
  const unsigned = await fetch(`${address}/api/v1/meeting-agenda`);
  assert.equal(unsigned.status, 401);
  service.dispose();
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await page.getByRole('alert').waitFor();
  report.checks.push('Unauthenticated reads and unloaded backend service are rejected');
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (cause) {
  report.errors.push(cause.stack ?? String(cause));
  await page?.screenshot({ path: join(output, 'failure.png') }).catch(() => {});
  throw cause;
} finally {
  await browser?.close();
  await vite?.close();
  await runtime?.close();
  globalThis.fetch = originalFetch;
  native.dispose();
  await rm(data, { recursive: true, force: true });
  await rm(fixture, { recursive: true, force: true });
  report.cleaned = true;
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log(await readFile(join(output, 'report.json'), 'utf8'));
}

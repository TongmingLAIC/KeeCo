import { expect, it } from 'vitest';
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { newSessionToken } from '@keeco/identity';
import { pgSessionStore } from '@keeco/session';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

it.skipIf(!process.env.KEECO_PEER_UI)(
  'shows the account device access on a narrow Web page and revokes it with the device',
  async () => {
    const world = await cloudCredentialWorld({
      maxConnections: 3,
      uiUpstream: 'http://127.0.0.1:5173'
    });
    const browser = await chromium.launch({ headless: true });
    const evidence = resolve('.local/peer-cloud-ui');
    await mkdir(evidence, { recursive: true });
    const report = {
      passed: false,
      cleaned: false,
      pageErrors: [] as string[],
      blockedExternalRequests: [] as string[],
      checks: [] as string[]
    };
    try {
      const origin = await world.app.listen({ host: '127.0.0.1', port: 0 });
      const registration = await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'cloud-ui@example.test', password: 'Isolated-cloud-ui-password-123' }
      });
      expect(registration.statusCode, registration.body).toBe(201);
      const cookie = world.cookieOf(registration),
        accountId = registration.json().accountId;
      const headers = { cookie, origin, host: new URL(origin).host };
      const invitation = await world.app.inject({
        method: 'POST',
        url: '/api/v1/account/device-access',
        headers
      });
      const code = JSON.parse(
        Buffer.from(
          invitation.json().authorizationCode.slice('keeco-connect:'.length),
          'base64url'
        ).toString()
      ).code;
      const key = newSessionToken();
      const paired = await world.app.inject({
        method: 'POST',
        url: '/api/v1/connectors/devices/pairing/consume',
        payload: { code, deviceKey: key, metadata: { ip: null, userAgent: '隔离手机' } }
      });
      expect(paired.statusCode, paired.body).toBe(200);
      const member = (
        await world.pool.query(
          'SELECT u.id,u.tenant_id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1',
          [accountId]
        )
      ).rows[0];
      const session = await pgSessionStore(world.pool).createSession({
        sessionId: newEntityId(),
        tenantId: member.tenant_id,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: member.id,
        title: '授权会话',
        now: new Date()
      });
      const context = await browser.newContext({
        locale: 'zh-CN',
        viewport: { width: 390, height: 844 }
      });
      await context.addCookies([
        {
          name: cookie.slice(0, cookie.indexOf('=')),
          value: cookie.slice(cookie.indexOf('=') + 1),
          url: origin,
          httpOnly: true,
          sameSite: 'Lax'
        }
      ]);
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) {
          report.blockedExternalRequests.push(url.origin);
          await route.abort();
        } else await route.continue();
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => report.pageErrors.push(error.message));
      const query = new URLSearchParams({
        plugin: '@keeco/plugins/starmap',
        connections: 'devices'
      });
      await page.goto(origin + '/market/plugins?' + query);
      expect(new URL(page.url()).origin).toBe(origin);
      const instanceId = (await world.app.inject('/api/v1/connection-instance')).json().instanceId;
      const directory = await world.app.inject({
        method: 'POST',
        url: '/api/v1/device-resources/sessions?scope=account',
        headers: { authorization: `Bearer ${key}` },
        payload: { targetDeviceId: instanceId }
      });
      expect(directory.statusCode, directory.body).toBe(200);
      const pairingId = directory.json().accountPairingId;
      expect(directory.json().sessions).toEqual([expect.objectContaining({ id: session.id })]);
      await page.getByText('隔离手机', { exact: true }).click();
      await page.getByText('此设备可用你的账号访问会话。', { exact: true }).waitFor();
      expect(await page.getByRole('button', { name: '会话授权', exact: true }).count()).toBe(0);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)
      ).toBe(true);
      report.checks.push('设备连接开放当前账号的会话，390px 页面显示访问范围');
      await page.screenshot({
        path: resolve(evidence, 'phone-device-access.png'),
        fullPage: true,
        animations: 'disabled'
      });
      await page.getByRole('button', { name: '撤销连接', exact: true }).focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog').filter({ hasText: '确认撤销' });
      await dialog.getByRole('button', { name: '确认撤销', exact: true }).focus();
      await page.keyboard.press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      const denied = await world.app.inject({
        method: 'POST',
        url: '/api/v1/device-resources/session-request',
        headers: { authorization: `Bearer ${key}` },
        payload: {
          version: 1,
          targetDeviceId: instanceId,
          pairingId,
          grantId: pairingId,
          sessionId: session.id,
          method: 'GET',
          path: `/api/v1/sessions/${session.id}`,
          query: {}
        }
      });
      expect(denied.statusCode).toBe(401);
      report.checks.push('键盘撤销设备后立即停止远端会话读取');
      const me = await context.request.get(origin + '/api/v1/me', { maxRedirects: 0 });
      expect(me.status()).toBe(200);
      expect((await me.json()).accountId).toBe(accountId);
      expect(await page.getByRole('dialog', { name: '登录已过期' }).count()).toBe(0);
      report.checks.push('撤销远端设备后浏览器仍登录原账号');
      expect(report.pageErrors).toEqual([]);
      expect(report.blockedExternalRequests).toEqual([]);
      report.passed = true;
    } finally {
      await browser.close();
      await world.close();
      report.cleaned = true;
      await writeFile(resolve(evidence, 'report.json'), JSON.stringify(report, null, 2));
    }
  },
  120000
);

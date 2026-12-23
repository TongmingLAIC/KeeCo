import { pluginPublicActions, type FeishuPermissionReport } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { shippedDeclaration } from '@keeco/plugins/composition';
import { availableFeishuMcpCatalog } from '@keeco/plugins/feishu';
import { chromium, type Browser, type Locator } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildSessionGraphFixture } from './helpers/session-graph-browser.js';

let browser: Browser;
let fixture: Awaited<ReturnType<typeof buildSessionGraphFixture>>;
const declaration = shippedDeclaration('feishu');
if (declaration?.specVersion !== '1.1') throw Error('Missing Feishu declaration');
const pkg = {
  packageKey: '@keeco/plugins/feishu',
  hostKey: 'feishu',
  digest: 'release',
  declaredCapabilities: declaration.capabilities,
  declaredConnections: declaration.connections,
  capabilityGroups: declaration.capabilityGroups,
  publicActions: pluginPublicActions(declaration.capabilities, declaration.publicActions)
};
const catalog = availableFeishuMcpCatalog([]);
const disabled = catalog.find((item) => item.name === 'approval.instances.get')!;
const enabledId = newEntityId();
const permissions = `/api/v1/standard-plugins/installations/${enabledId}/feishu-permissions`;
const binding = { connectionId: newEntityId(), appId: newEntityId() };
const auth = { ...binding, providerId: 'feishu', authMethod: 'oauth-pkce', expiresAt: null };
const definition = 'approval:approval:read';
const instance = 'approval:instance:read';
const task = 'approval:task:read';

async function withinViewport(control: Locator) {
  await expect
    .poll(() =>
      control.evaluate((node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.left >= 0 &&
          rect.right <= innerWidth + 1 &&
          rect.top >= 0 &&
          rect.bottom <= innerHeight + 1 &&
          node.scrollWidth <= node.clientWidth + 1
        );
      })
    )
    .toBe(true);
}

function report(scopes: string[], disabledModules: string[]): FeishuPermissionReport {
  const label = '飞书个人账号';
  return {
    identities: [
      {
        id: binding.connectionId,
        kind: 'user',
        label,
        clientId: 'cli_1',
        tenantKey: 'tenant',
        status: 'active'
      }
    ],
    selectedId: binding.connectionId,
    account: { label, status: 'active', scopes, disabledModules },
    userBinding: { ...binding, authMethod: 'oauth-pkce', grantedScopes: scopes },
    platform: { status: 'unconnected' },
    features: [],
    scopeTitles: {},
    mcpCatalog: catalog,
    mcpAuto: true
  };
}

beforeAll(async () => {
  fixture = await buildSessionGraphFixture('tests/fixtures/feishu-permissions.tsx');
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

it.each([1200, 390])(
  'keeps approval grants and disabled operations distinct at %i px',
  async (width) => {
    const page = await browser.newPage({
      viewport: { width, height: 860 },
      locale: 'zh-CN',
      hasTouch: width === 390
    });
    const errors: string[] = [];
    const updates: unknown[] = [];
    const calls: unknown[] = [];
    const attemptId = newEntityId();
    let scopes = ['offline_access', definition];
    let offline = false;
    const localChanges: unknown[] = [];
    let disabledModules = [disabled.id];
    page.setDefaultTimeout(10000);
    page.on('pageerror', (e) => errors.push(e.message));
    try {
      await page.context().route('**/*', (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== 'http://session.test') return route.abort();
        if (url.pathname === '/public/logo-mark.svg')
          return route.fulfill({ path: 'public/logo-mark.svg' });
        if (
          url.pathname === '/api/v1/connections/attempts/' + attemptId &&
          req.method() === 'DELETE'
        )
          return route.fulfill({ json: { canceled: true } });
        if (url.pathname === permissions && req.method() === 'PATCH') {
          const change = req.postDataJSON();
          localChanges.push(change);
          disabledModules = change.enabled ? [] : [change.module];
          return route.fulfill({ status: 204 });
        }
        if (url.pathname === permissions && req.method() === 'GET')
          return route.fulfill({ json: report(scopes, disabledModules) });
        if (url.pathname === permissions + '/sync' && req.method() === 'POST') {
          updates.push(req.postDataJSON());
          if (offline) return route.fulfill({ status: 503, json: {} });
          return route.fulfill({ json: report(scopes, disabledModules) });
        }
        if (url.pathname === '/api/v1/connections/attempts' && req.method() === 'POST') {
          const body = req.postDataJSON();
          calls.push(body);
          scopes = [...new Set<string>([...scopes, ...body.requestedScopes])];
          return route.fulfill({
            json: {
              ...auth,
              requestedScopes: scopes,
              attemptId,
              status: 'completed',
              step: null,
              failureCode: null,
              returnTo: null
            }
          });
        }
        if (url.pathname === '/api/v1/connections' && req.method() === 'GET')
          return route.fulfill({
            json: {
              connections: [
                {
                  ...auth,
                  externalAccountId: 'external',
                  grantedScopes: scopes,
                  enabledOperations: [],
                  status: 'active',
                  credentialRevision: 2
                }
              ]
            }
          });
        errors.push(req.method() + ' ' + url.pathname);
        return route.abort();
      });
      await page.addInitScript((value) => {
        Object.assign(window, JSON.parse(value));
      }, JSON.stringify({ pkg, enabledId }));
      await fixture.open(page, '<header></header><div id="root"></div>');
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await button('管理权限').waitFor();
      const card = page.getByRole('region', { name: '飞书账号' });
      expect(await card.getByRole('button', { name: '管理权限' }).isVisible()).toBe(true);
      expect(await card.getByRole('button', { name: '管理连接' }).isVisible()).toBe(true);
      await button('管理权限').click();
      await button('按权限').waitFor();
      const headings = page
        .getByRole('dialog')
        .getByText('管理权限', { exact: true })
        .filter({ visible: true });
      expect(await headings.count()).toBe(1);
      if (width === 390) {
        await button('按权限').tap();
        await page.getByRole('combobox', { name: '权限领域' }).press('Enter');
        await page.getByText(/^审批\s+\d+$/).tap();
      } else {
        const nav = page.getByRole('navigation', { name: '权限领域' });
        const count = async () =>
          (await nav.locator('small').allTextContents()).reduce((sum, t) => sum + Number(t), 0);
        expect(await nav.getByRole('button').count()).toBe(18);
        expect(await count()).toBe(320);
        await button('按权限').press('Enter');
        expect(await count()).toBe(180);
        await button('审批').click();
      }
      await button('读取审批实例').waitFor();
      await page.evaluate(() => document.fonts.ready);
      await withinViewport(button('读取审批实例'));
      await withinViewport(button('按组授权 · 审批查询'));
      await button('按组授权 · 审批查询').click();
      await button('前往飞书授权').waitFor();
      await withinViewport(button('前往飞书授权'));
      const confirmation = await page.getByRole('dialog').last().innerText();
      expect(confirmation).toContain(instance);
      expect(confirmation).toContain(task);
      expect(confirmation).not.toContain(definition);
      if (width === 390) {
        await button('取消').click();
        await button('读取审批实例').click();
      }
      await button('前往飞书授权').click();
      await button('完成').click();
      expect(calls).toMatchObject([
        {
          ...binding,
          includeGrantedScopes: true,
          requestedScopes:
            width === 390 ? [instance, 'offline_access'] : [instance, task, 'offline_access']
        }
      ]);
      expect(updates).toEqual([{ ...binding, afterConsent: true }]);
      expect(await button('读取审批实例').innerText()).toContain('已授权');
      await button('按操作').click();
      expect(await button(disabled.title).innerText()).toContain('已授权');
      expect(await button('查询用户的已发起列表').innerText()).toContain('已启用');
      await withinViewport(button(disabled.title));
      offline = true;
      await button('同步权限').click();
      await page.getByText('同步失败', { exact: true }).waitFor();
      offline = false;
      await button('重试').click();
      await button('完成').click();
      expect(updates.slice(1)).toEqual([binding, binding]);
      expect(localChanges).toEqual([]);
      await button(disabled.title).click();
      await button('在 KeeCo 启用').click();
      await expect.poll(() => button(disabled.title).innerText()).toContain('已启用');
      await button(disabled.title).click();
      await button('确认停用').click();
      await expect.poll(() => button(disabled.title).innerText()).toContain('已授权');
      expect(localChanges).toEqual(
        [true, false].map((enabled) => ({
          connectionId: binding.connectionId,
          module: disabled.id,
          enabled
        }))
      );
      expect(await button(disabled.title).innerText()).toContain('已授权');
      await button('按权限').click();
      expect((await button('读取审批任务').innerText()).includes('已授权')).toBe(width !== 390);
      scopes = scopes.filter((scope) => scope !== instance);
      await button('同步权限').click();
      await page.getByText('飞书权限已收回', { exact: true }).waitFor();
      await button('查看权限').click();
      expect(await button('读取审批实例').innerText()).not.toContain('已授权');
      expect(await button('查看审批定义').innerText()).toContain('已授权');
      await button('按操作').click();
      expect(await button(disabled.title).innerText()).toContain('待授权');
      expect(await button('查询用户的已发起列表').innerText()).toContain('待授权');
      expect(calls).toHaveLength(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width
      );
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
);

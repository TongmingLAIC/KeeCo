import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ExecutionPluginCatalogItemView } from '../../../shared/api/types';
import type { PluginDisplayDocument } from './display';
import { executionItemToDisplay } from './display';
import { PluginAvailabilityStatus } from './PluginAvailabilityStatus';
import { PluginProductDetail } from './PluginProductDetail';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { PluginDetailPanel } from '../../pages/PluginDetailDrawer';
import { MobileShellProvider, MobileShellTopBar } from '@keeco/components/mobile/MobileShell';

afterEach(cleanup);
const document: PluginDisplayDocument = {
  schemaVersion: 'tlaic.plugin.display/v1',
  product: {
    sourceNamespace: 'bundled',
    packageKey: 'monitor',
    name: '运行监测',
    summary: '诊断事件',
    documentation: '# 运行监测\n\n记录事件。',
    publisher: 'KeeCo',
    publisherOrigin: 'first-party',
    distributionSource: 'bundled',
    delivery: 'builtin-static',
    sceneTags: ['Cordis', '运行时'],
    contracts: ['cordis.service']
  },
  release: null,
  context: { kind: 'enterprise', installation: 'installed', health: 'available' },
  actions: []
};

it('opens a bundled optimizer example as a session draft using its real slash command', () => {
  const item = {
    id: 'test-row',
    name: '技能优化',
    selectable: true,
    availability: 'ready',
    cordisDocument: {
      ...document,
      product: { ...document.product, packageKey: 'skill-optimizer', name: '技能优化' }
    }
  } as ExecutionPluginCatalogItemView;
  function Draft() {
    return <output>{useLocation().state?.launchPrompt}</output>;
  }
  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<PluginDetailPanel plugin={item} onClose={() => {}} />} />
        <Route path="/session" element={<Draft />} />
      </Routes>
    </MemoryRouter>
  );
  fireEvent.click(screen.getByRole('button', { name: /在会话中使用/ }));
  expect(screen.getByRole('status').textContent).toMatch(/^\/skill-optimize 比较待办提取技能/);
});

it('starts a generic plugin trial without choosing a task; only an explicit example supplies draft text', () => {
  const onTry = vi.fn();
  render(
    <PluginProductDetail
      document={{
        ...document,
        product: { ...document.product, packageKey: 'connector-http-request', name: 'HTTP 请求' }
      }}
      onTry={onTry}
    />,
    { wrapper: MemoryRouter }
  );
  const trial = screen.getByRole('button', { name: '立即试用' });
  expect(trial.closest('header')).toBeTruthy();
  expect(screen.queryByRole('region', { name: '版本与安装' })).toBeNull();
  fireEvent.click(trial);
  expect(onTry).toHaveBeenLastCalledWith('');
  const prompt = '读取我已授权的 HTTPS 接口，整理返回的数据。';
  expect(screen.getByText(prompt).closest('button')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: `在会话中使用：${prompt}` }));
  expect(onTry).toHaveBeenLastCalledWith(prompt);
  expect(onTry).toHaveBeenCalledTimes(2);
});

it('groups version and installation actions below the header and keeps product actions accessible', () => {
  const onAction = vi.fn();
  render(
    <PluginProductDetail
      document={{
        ...document,
        release: {
          sourceNamespace: 'bundled',
          releaseId: 'monitor',
          releaseDigest: 'monitor-release',
          version: 'v1.2.3',
          protocol: 'builtin',
          delivery: 'builtin-static',
          catalogOnly: false,
          compatibility: {},
          permissionSummary: [],
          publishedAt: '2026-01-01T00:00:00Z'
        },
        actions: [
          { code: 'install', executable: false, blockers: ['explicit_upgrade_required'] },
          { code: 'update', executable: true, blockers: [] },
          { code: 'select', executable: true, blockers: [] }
        ]
      }}
      onAction={onAction}
    />,
    { wrapper: MemoryRouter }
  );
  const select = screen.getByRole('button', { name: '选择' });
  const section = screen.getByRole('region', { name: '版本与安装' });
  expect(select.closest('header')?.nextElementSibling).toBe(section);
  expect(screen.getByText('1.2.3').closest('section')).toBe(section);
  const controls = within(section);
  expect(controls.getByText('已安装其他版本')).toBeTruthy();
  expect(controls.getByRole('button', { name: '安装' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(controls.getByRole('button', { name: '更新' }));
  expect(onAction).toHaveBeenCalledWith('update');
  fireEvent.click(select);
  expect(onAction).toHaveBeenLastCalledWith('select');
});

it('keeps installation, configuration and session admission separate from availability', () => {
  const view = render(<PluginAvailabilityStatus document={document} details />);
  expect(screen.getByText('可用')).toBeTruthy();
  view.rerender(
    <PluginAvailabilityStatus
      document={{ ...document, context: { ...document.context, installation: 'not-installed' } }}
      details
    />
  );
  expect(screen.getByText('尚未安装')).toBeTruthy();
  expect(screen.queryByText('可用')).toBeNull();
  view.rerender(
    <PluginAvailabilityStatus
      document={{
        ...document,
        context: {
          ...document.context,
          admission: 'session_unavailable',
          configuration: 'required'
        }
      }}
      details
    />
  );
  expect(screen.getByText('需要配置')).toBeTruthy();
  expect(screen.queryByText('可用')).toBeNull();
  view.rerender(
    <PluginAvailabilityStatus
      document={{ ...document, context: { ...document.context, admission: 'session_unavailable' } }}
      details
    />
  );
  expect(screen.getByText('当前会话无法使用此插件')).toBeTruthy();
  view.rerender(
    <PluginAvailabilityStatus
      document={{ ...document, context: { ...document.context, health: undefined } }}
      details
    />
  );
  expect(screen.getByText('尚未确认插件可用，请检查连接与配置。')).toBeTruthy();
  expect(screen.queryByText('可用')).toBeNull();
});

it('shows user guides while keeping developer files and runtime tags out of session details', () => {
  const display = executionItemToDisplay({
    cordisDocument: document
  } as ExecutionPluginCatalogItemView);
  expect(display.product).toEqual(document.product);
  expect(display.release).toBeNull();
  expect(display.context.kind).toBe('selector');
  render(
    <PluginProductDetail
      document={display}
      documentationFiles={[
        {
          path: 'README.md',
          title: '插件说明',
          content: document.product.documentation!,
          digest: 'sha256:readme'
        },
        {
          path: 'configuration.md',
          title: '配置逻辑与表单',
          content: '# 配置范围\n\n默认保留 300 条，保存后用于后续任务。\n\n[返回说明](README.md)',
          digest: 'sha256:configuration'
        },
        {
          path: 'plugin.json',
          title: '插件清单',
          content: '{"internal":true}',
          digest: 'sha256:manifest'
        }
      ]}
    />,
    { wrapper: MemoryRouter }
  );
  expect(screen.queryByText('Cordis')).toBeNull();
  expect(screen.queryByText('运行时')).toBeNull();
  fireEvent.click(screen.getByText('相关文档'));
  expect(screen.queryByText('插件清单')).toBeNull();
  expect(screen.queryByText('configuration.md')).toBeNull();
  const configGuide = screen.getByRole('button', { name: /配置逻辑与表单/ });
  expect(configGuide.hasAttribute('aria-current')).toBe(false);
  fireEvent.click(configGuide);
  expect(configGuide.getAttribute('aria-current')).toBe('page');
  expect(screen.getByRole('heading', { name: '配置范围' })).toBeTruthy();
  expect(screen.getByText('默认保留 300 条，保存后用于后续任务。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回说明' }));
  expect(screen.getAllByText('记录事件。').length).toBeGreaterThan(0);
});

it('puts an icon-only return control in the detail heading', () => {
  const onBack = vi.fn();
  render(
    <MemoryRouter>
      <PluginProductDetail document={document} onBack={onBack} backLabel="返回插件目录" />
    </MemoryRouter>
  );
  const back = screen.getByRole('button', { name: '返回插件目录' });
  expect(back.closest('.plugin-detail-header')).toBeTruthy();
  expect(back.closest('.plugin-detail-return')).toBeTruthy();
  expect(back.textContent).toBe('');
  expect(screen.queryByRole('navigation', { name: '详情导航' })).toBeNull();
  fireEvent.click(back);
  expect(onBack).toHaveBeenCalledOnce();
});

it('keeps plugin content and management separate and retains an unsaved management draft across detail and management views', () => {
  render(
    <PluginProductDetail
      document={document}
      installationContent={
        <label>
          连接草稿
          <input aria-label="连接草稿" defaultValue="" />
        </label>
      }
    />,
    { wrapper: MemoryRouter }
  );
  expect(screen.getByText('诊断事件')).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '管理' }));
  const detailReturn = screen.getByRole('button', { name: '插件详情' });
  expect(detailReturn.closest('.plugin-detail-header')).toBeTruthy();
  expect(detailReturn.textContent).toBe('');
  fireEvent.change(screen.getByLabelText('连接草稿'), { target: { value: 'keep-this-draft' } });
  fireEvent.click(detailReturn);
  expect(screen.getByText('诊断事件')).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '管理' }));
  expect(screen.getByDisplayValue('keep-this-draft')).toBeTruthy();
});

it('shows the selected plugin name and return control in the mobile top bar', () => {
  const onBack = vi.fn();
  render(
    <MobileShellProvider>
      <MobileShellTopBar title="能力" />
      <PluginProductDetail document={document} onBack={onBack} backLabel="返回插件目录" />
    </MobileShellProvider>,
    { wrapper: MemoryRouter }
  );
  expect(
    screen.getByRole('heading', { name: '运行监测' }).closest('.keeco-mobile-top-bar')
  ).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
  expect(onBack).toHaveBeenCalledOnce();
});

it('names unknown plugin action and blocker codes instead of leaking them', () => {
  const onAction = vi.fn();
  render(
    <PluginProductDetail
      document={{
        ...document,
        release: null,
        actions: [{ code: 'future_action', executable: true, blockers: ['future_blocker'] }]
      }}
      onAction={onAction}
    />,
    { wrapper: MemoryRouter }
  );
  expect(screen.getByRole('button', { name: '其他操作' })).toBeTruthy();
  expect(screen.getByText('暂不可用')).toBeTruthy();
  expect(screen.queryByText(/future_action|future_blocker/)).toBeNull();
});

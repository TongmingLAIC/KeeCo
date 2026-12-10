import type { ReactElement } from 'react';
import type { ExecutionPluginCatalogItemView } from '@keeco/shared/api';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PluginDetailPanel } from './PluginDetailDrawer';
afterEach(cleanup);

const rendered = (node: ReactElement) => render(node, { wrapper: MemoryRouter });
const plugin: ExecutionPluginCatalogItemView = {
  id: 'search',
  name: '资料检索',
  contract: 'harness.tool.v1',
  category: 'tool',
  summary: '检索资料',
  providerName: 'KeeCo',
  configurationRequired: true,
  configurationStatus: 'unconfigured',
  availability: 'unavailable',
  selectable: false,
  removable: false,
  abilities: [],
  surfaces: []
};
describe('runtime plugin detail after legacy store removal', () => {
  it('shows configuration status and opens installed plugins without discarding the current session', () => {
    const close = vi.fn();
    rendered(<PluginDetailPanel plugin={plugin} onClose={close} />);
    expect(screen.getByText('未配置')).toBeTruthy();
    expect(screen.getByRole('link', { name: '已安装插件' }).getAttribute('href')).toBe(
      '/market/plugins?view=installed'
    );
    expect(screen.queryByRole('button', { name: '保存配置' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回插件目录' }));
    expect(close).toHaveBeenCalledOnce();
  });
  it('retains a read-only record of the executed plugin', () => {
    rendered(<PluginDetailPanel plugin={plugin} onClose={vi.fn()} executionRecord />);
    expect(screen.getByText('本轮装载的能力')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '已安装插件' })).toBeNull();
  });
});

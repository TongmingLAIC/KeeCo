import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import { ManagementScopeContext } from '@keeco/shared/auth/ManagementScopeContext';
import { pluginGovernanceApi } from '@keeco/shared/api/runtimePlugins';
import PluginsPage from './PluginsPage';

vi.mock('@keeco/shared/api/runtimePlugins', () => ({
  pluginGovernanceApi: { list: vi.fn(), detail: vi.fn(), change: vi.fn() }
}));

const rows = [
  ['文本规范化', 'text-tools', '1.0.0', '正常运行', ''],
  ['文档转换', 'document-convert', '2.1.0', '等待调用结束', '仍有 2 项尚未结束'],
  ['知识检索', 'knowledge-search', '1.4.2', '加载未完成', '检查配置与资源权限'],
  ['CSV 导出', 'csv-export', '1.2.0', '未接受新调用', '配置与记录保留'],
  ['模型运行时', 'llm', '随产品', '模型提供方与路由已就绪', ''],
  ['工具运行时', 'tools', '随产品', '工具调用服务已就绪', ''],
  ['会话持久化', 'sessionPersistence', '随产品', '会话记录存储可用', ''],
  ['记忆', 'keeco.memory', '0.1.0', '记忆服务可用', '']
] as const;

describe('插件列表', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('详情加载失败时提供刷新与返回入口，避免直接显示服务错误', async () => {
    vi.mocked(pluginGovernanceApi.list).mockRejectedValue(new Error('internal list error'));
    vi.mocked(pluginGovernanceApi.detail).mockRejectedValue(new Error('internal plugin error'));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/?plugin=text-tools']}>
          <ManagementScopeContext.Provider value={{ tenantId: 'tenant' }}>
            <PluginsPage />
          </ManagementScopeContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(await screen.findByText('插件详情读取失败')).toBeTruthy();
    expect(screen.queryByText(/internal .* error/)).toBeNull();
    expect(screen.getByRole('button', { name: '返回插件列表' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '刷新列表' })).toBeTruthy();
  });

  it('在记录里保留最后一条插件的运行情况', async () => {
    vi.mocked(pluginGovernanceApi.list).mockResolvedValue({
      observedAt: '2026-11-05T02:12:00.000Z',
      entries: rows.map(([name, identifier, version, situation, note], index) => ({
        icon: index === 0 ? 'data:image/svg+xml;base64,PHN2Zy8+' : undefined,
        key: identifier,
        name,
        identifier,
        entryId: identifier,
        version,
        source: index < 4 ? '自建扩展' : '内置',
        publisher: 'KeeCo',
        status: '已加载',
        situation,
        note,
        permission:
          index < 4 ? '当前企业' : identifier === 'keeco.memory' ? '随产品提供' : '基础服务',
        manageable: index < 4,
        enterprise: index < 4,
        textConfiguration: false,
        controlVersion: null,
        capabilities: [],
        operations: [],
        dependencies: []
      }))
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <AuthContext.Provider
            value={
              {
                user: {
                  id: 'operator',
                  accountId: 'account',
                  name: '林晓',
                  email: 'lin@example.com',
                  roles: []
                },
                status: 'authenticated'
              } as unknown as AuthContextValue
            }
          >
            <ManagementScopeContext.Provider value={{ tenantId: 'tenant' }}>
              <main className="console-page-scroll" style={{ width: 768 }}>
                <PluginsPage />
              </main>
            </ManagementScopeContext.Provider>
          </AuthContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(screen.getByText('发布方')).toBeTruthy();
    expect(screen.getByRole('button', { name: '刷新' }).getAttribute('aria-busy')).toBe('false');
    expect(screen.getByRole('status').querySelector('.loading-logo')).toBeTruthy();
    const last = await waitFor(() => screen.getByRole('link', { name: /记忆 · keeco.memory/ }));
    const first = screen.getByRole('link', { name: /文本规范化 · text-tools/ });
    expect(first.querySelector('img')?.getAttribute('src')).toBe(
      'data:image/svg+xml;base64,PHN2Zy8+'
    );
    expect(last.textContent).toContain('记忆服务可用');
    expect(last.textContent).toContain('只读');
    expect(last.textContent).toContain('随产品提供');
    expect(last.textContent).toContain('内置');
    expect(last.getAttribute('data-last-plugin')).toBe('');
  });
});

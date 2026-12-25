import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App as AntdApp } from 'antd';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GovernanceDetail } from '@keeco/shared/api/runtimePlugins';
import { PluginGovernanceDetail } from './PluginGovernanceDetail';

vi.mock('@keeco/shared/api/runtimePlugins', async () => ({
  ...(await vi.importActual('@keeco/shared/api/runtimePlugins')),
  pluginGovernanceApi: { list: vi.fn(), detail: vi.fn(), change: vi.fn() }
}));

const detail = (pending: boolean): GovernanceDetail => ({
  observedAt: '2026-11-05T02:12:00.000Z',
  entry: {
    key: 'native/text',
    name: '文本规范化',
    identifier: '@keeco/text-tools',
    entryId: 'keeco-text-tools',
    version: '1.0.0',
    source: 'KeeCo 扩展',
    publisher: 'KeeCo',
    status: '已加载',
    situation: '正常运行',
    note: '',
    permission: '当前企业',
    manageable: true,
    enterprise: true,
    textConfiguration: true,
    controlVersion: 3,
    capabilities: [],
    operations: ['text.normalize'],
    dependencies: ['工具运行时 · 已就绪']
  },
  configuration: {
    desired: { form: 'NFKC', casing: pending ? 'lower' : 'preserve' },
    effective: { form: 'NFKC', casing: 'preserve' },
    savedAt: '2026-11-05T02:13:06.000Z',
    effectiveAt: '2026-11-05T02:02:18.000Z',
    matchesEffective: !pending,
    pendingReason: pending ? 'calls' : null
  },
  history: [
    {
      kind: 'configure',
      at: '2026-11-05T02:13:06.000Z',
      result: pending ? 'pending' : 'applied',
      actor: '林晓'
    }
  ]
});

function renderDetail(data: GovernanceDetail) {
  return render(
    <AntdApp>
      <PluginGovernanceDetail
        data={data}
        tenantId="tenant"
        refresh={async () => undefined}
        onBack={() => undefined}
        stale={false}
        refreshing={false}
        deny={() => undefined}
      />
    </AntdApp>
  );
}

describe('插件配置生效', () => {
  afterEach(() => cleanup());

  it('把已保存和当前生效分开说明', () => {
    renderDetail(detail(true));
    fireEvent.click(screen.getByRole('button', { name: '已保存，待生效' }));
    expect(screen.getByText('配置已保存，尚未生效')).toBeTruthy();
    expect(
      screen.getByText('当前仍使用原配置。正在等待已有调用结束，生效结果尚未确认。')
    ).toBeTruthy();
    expect(screen.getAllByText('NFKC')).toHaveLength(2);
    expect(screen.getByText('保持原样')).toBeTruthy();
    expect(screen.getByText('转为小写')).toBeTruthy();
    expect(screen.queryByText('配置已生效')).toBeNull();
  });

  it('生效后单独给出生效结果', () => {
    renderDetail(detail(false));
    expect(screen.getByText('配置生效 · 林晓')).toBeTruthy();
    expect(screen.getByText(/插件已加载，操作已注册/)).toBeTruthy();
    expect(screen.queryByText('配置已保存，尚未生效')).toBeNull();
  });

  it('没有独立操作的内置插件区分运行状态和能力', () => {
    const data = detail(false);
    renderDetail({
      ...data,
      configuration: null,
      entry: {
        ...data.entry,
        enterprise: false,
        manageable: false,
        textConfiguration: false,
        operations: [],
        capabilities: [],
        source: '内置',
        permission: '随产品提供'
      }
    });
    expect(screen.getByText('提供能力').closest('div')?.textContent).toContain('未声明独立操作');
    expect(screen.queryByRole('button', { name: '编辑配置' })).toBeNull();
  });

  it('没有配置项的插件只提供启用与停用', () => {
    const base = detail(false);
    renderDetail({
      ...base,
      entry: { ...base.entry, textConfiguration: false, operations: [] },
      configuration: null
    });
    expect(screen.getByText('启用、停用')).toBeTruthy();
    expect(screen.getByText('此插件没有可调整的配置项，只能查看状态并启用或停用。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '编辑配置' })).toBeNull();
  });

  it('把被拒绝的版本升级写成中文而不是原始结果码', () => {
    const base = detail(false);
    renderDetail({
      ...base,
      history: [
        {
          kind: 'upgrade',
          at: '2026-11-05T02:13:06.000Z',
          result: 'rejected',
          actor: '林晓'
        }
      ]
    });
    expect(screen.getByText('升级已拒绝 · 林晓')).toBeTruthy();
    expect(screen.queryByText(/rejected/)).toBeNull();
  });

  it('把未命名或未知的操作结果写成中文而不是原始结果码', () => {
    const base = detail(false);
    renderDetail({
      ...base,
      history: [
        {
          kind: 'recover',
          at: '2026-11-05T02:13:06.000Z',
          result: 'rejected',
          actor: '林晓'
        },
        {
          kind: 'future-operation',
          at: '2026-11-05T02:14:06.000Z',
          result: 'mystery',
          actor: '周航'
        }
      ]
    });
    expect(screen.getByText('操作结果未确认 · 林晓')).toBeTruthy();
    expect(screen.getByText('操作结果未确认 · 周航')).toBeTruthy();
    expect(screen.queryByText(/rejected|mystery/)).toBeNull();
  });

  it('只读的企业安装不提示可以启停', () => {
    const base = detail(false);
    renderDetail({
      ...base,
      entry: { ...base.entry, manageable: false, textConfiguration: false },
      configuration: null
    });
    expect(screen.getByText('当前身份只能查看此插件的运行状态。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '停用插件' })).toBeNull();
  });
});

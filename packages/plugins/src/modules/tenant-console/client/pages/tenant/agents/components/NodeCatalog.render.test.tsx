import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NodeCatalog } from '@keeco/plugins/authoring/client/agentWorkflow/components/NodeCatalog';

afterEach(cleanup);

describe('NodeCatalog', () => {
  it('explains an empty search instead of leaving the material drawer blank', () => {
    render(<NodeCatalog onAdd={() => undefined} />);

    fireEvent.change(screen.getByRole('textbox', { name: '搜索节点' }), {
      target: { value: '不存在的节点类型' }
    });

    expect(screen.getByText('没有匹配的节点')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('0 个节点');
    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(screen.getByRole('button', { name: '添加智能体调用节点' })).toBeTruthy();
  });

  it('keeps insertion guidance out of the material list and adds the selected material', () => {
    const onAdd = vi.fn();
    render(
      <NodeCatalog
        insertionContext={{
          mode: 'free',
          text: '单击独立添加，不会自动连线；拖到连线上可直接插入',
          intent: {}
        }}
        onAdd={onAdd}
      />
    );

    expect(screen.queryByText('单击独立添加，不会自动连线；拖到连线上可直接插入')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '添加智能体调用节点' }));
    expect(onAdd).toHaveBeenCalledWith('AgentCall');
  });

  it('keeps low-level primitives behind progressive disclosure and searchable', () => {
    render(<NodeCatalog onAdd={() => undefined} />);

    expect(screen.getByRole('button', { name: '添加智能体调用节点' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加大模型调用节点' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加Webhook 请求节点' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加提示词模板节点' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '添加数据转换节点' })).toBeNull();

    const advanced = screen.getByRole('switch', { name: '显示高级节点' });
    fireEvent.click(advanced);
    expect(advanced.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: '添加大模型调用节点' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加数据转换节点' })).toBeTruthy();

    fireEvent.click(advanced);
    fireEvent.click(screen.getByRole('button', { name: '智能' }));
    expect(screen.queryByRole('button', { name: '添加提示词模板节点' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: '搜索节点' }), {
      target: { value: '数据转换' }
    });
    expect(screen.getByRole('button', { name: '添加数据转换节点' })).toBeTruthy();
  });
});

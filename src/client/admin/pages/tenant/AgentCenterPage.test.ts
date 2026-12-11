// @vitest-environment jsdom

import { render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AgentIdentityCell,
  agentCreatePath,
  agentEditPath,
  canEditAgentFromLibrary,
  canPublishAgentFromLibrary
} from './AgentCenterPage';
import { agentImportStudioPath, agentStudioPath } from './agents/agentRoutes';

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

describe('AgentCenterPage paths', () => {
  it('把新建导向工作室，外部导入留在智能体库', () => {
    expect(agentCreatePath('tenant / 1')).toBe('/tenant/agent/studio?tid=tenant%20%2F%201');
    expect(agentCreatePath('tenant / 1', 'import')).toBe(
      '/tenant/agent?tid=tenant%20%2F%201&task=import'
    );
  });

  it('支持把 Git 来源带入新建 Studio', () => {
    expect(agentImportStudioPath('tenant / 1', 'git')).toBe(
      '/tenant/agent/git-studio?tid=tenant%20%2F%201'
    );
    expect(agentImportStudioPath('tenant / 1', 'source')).toContain('/agent/source-studio');
    expect(agentStudioPath('tenant / 1')).toContain('/agent/studio');
  });

  it('把普通智能体编辑操作导向 Agent Studio', () => {
    expect(agentEditPath('tenant / 1', 'agent / 9', 'native')).toBe(
      '/tenant/agent/studio?tid=tenant%20%2F%201&id=agent%20%2F%209'
    );
    expect(agentEditPath('tenant / 1', 'agent / 9', 'native')).not.toContain('/workflow');
  });

  it('把 Git 来源智能体导向对应 Import Studio', () => {
    expect(agentEditPath('tenant / 1', 'agent / 9', 'git')).toBe(
      '/tenant/agent/git-studio?tid=tenant%20%2F%201&id=agent%20%2F%209'
    );
    expect(agentEditPath('tenant / 1', 'agent / 9', 'source')).toBe(
      '/tenant/agent/source-studio?tid=tenant%20%2F%201&id=agent%20%2F%209'
    );
  });

  it('只有平台原生智能体显示列表发布操作', () => {
    expect(canPublishAgentFromLibrary({ id: 'native', name: '原生', version: 1 })).toBe(true);
    expect(
      canPublishAgentFromLibrary({ id: 'oci', name: 'OCI', version: 1, sourceKind: 'oci' })
    ).toBe(false);
    expect(
      canPublishAgentFromLibrary({ id: 'git', name: 'Git', version: 1, sourceKind: 'git' })
    ).toBe(false);
    expect(
      canPublishAgentFromLibrary({
        id: 'template',
        name: '模板',
        version: 1,
        sourceKind: 'template'
      })
    ).toBe(false);
  });

  it('已停用 OCI 编辑入口，保留 Git 和源码入口', () => {
    expect(canEditAgentFromLibrary({ id: 'oci', name: 'OCI', version: 1, sourceKind: 'oci' })).toBe(
      false
    );
    expect(canEditAgentFromLibrary({ id: 'git', name: 'Git', version: 1, sourceKind: 'git' })).toBe(
      true
    );
    expect(
      canEditAgentFromLibrary({ id: 'source', name: '源码', version: 1, sourceKind: 'source' })
    ).toBe(true);
  });

  it('把智能体名称和简介显示为同一个分层身份块', () => {
    const { container } = render(
      createElement(AgentIdentityCell, {
        agent: {
          id: 'agent-a',
          name: 'KeeCo 办公助手',
          description: 'KeeCo 的办公助手',
          version: 3
        }
      })
    );

    expect(screen.getByText('KeeCo 办公助手')).toBeTruthy();
    expect(screen.getByText('平台原生 · 草稿')).toBeTruthy();
    expect(screen.queryByText('KeeCo 的办公助手')).toBeNull();
    expect(container.querySelector('.agent-catalog-identity')).toBeTruthy();
  });

  it('无头像时渲染首字符占位，配置静态头像时渲染图片', () => {
    const fallback = render(
      createElement(AgentIdentityCell, {
        agent: { id: 'agent-a', name: 'KeeCo 办公助手', version: 1 }
      })
    );
    const mark = fallback.container.querySelector('.agent-catalog-avatar');
    expect(mark?.getAttribute('data-avatar-state')).toBe('initial');
    expect(mark?.textContent).toBe('K');
    fallback.unmount();

    const withAvatar = render(
      createElement(AgentIdentityCell, {
        agent: {
          id: 'agent-b',
          name: '报表机器人',
          avatarRef: '/agent-avatars/chart.svg',
          version: 1
        }
      })
    );
    const image = withAvatar.container.querySelector('.agent-catalog-avatar');
    expect(image?.getAttribute('data-avatar-state')).toBe('image');
    expect(image?.querySelector('img')?.getAttribute('src')).toBe('/agent-avatars/chart.svg');
  });
});

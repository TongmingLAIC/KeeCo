import { App as AntdApp } from 'antd';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultProtocolRouteGraph } from '../../shared/domain/protocolRouteGraph';
import { ProtocolRouteGraphView } from './ProtocolRouteGraphView';
import {
  buildProtocolRouteFlowEdges,
  buildProtocolRouteFlowNodes,
  defaultOpenStrategy,
  isValidProtocolFlowConnection,
  resolveOpenRouteConnection
} from './protocolRouteFlow';

type MockEdgeProps = {
  id: string;
  data?: unknown;
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: string;
  targetPosition: string;
};

vi.mock('@xyflow/react', () => {
  return {
    ReactFlowProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
    ReactFlow: ({
      children,
      edges = [],
      edgeTypes = {}
    }: {
      children?: ReactNode;
      edges?: Array<{ id: string; type?: string; data?: unknown }>;
      edgeTypes?: Record<string, ComponentType<MockEdgeProps>>;
    }) => (
      <div data-testid="react-flow">
        {edges.map((edge) => {
          const EdgeComponent = edge.type ? edgeTypes[edge.type] : undefined;
          if (!EdgeComponent) return null;
          return (
            <EdgeComponent
              key={edge.id}
              id={edge.id}
              data={edge.data}
              sourceX={0}
              sourceY={0}
              targetX={100}
              targetY={0}
              sourcePosition="right"
              targetPosition="left"
            />
          );
        })}
        {children}
      </div>
    ),
    Background: () => null,
    Handle: () => null,
    BaseEdge: () => null,
    EdgeLabelRenderer: ({ children }: { children: ReactNode }) => <>{children}</>,
    Position: { Left: 'left', Right: 'right' },
    getSmoothStepPath: () => ['M0 0', 0, 0],
    useNodesState: (initial: unknown) => [initial, vi.fn(), vi.fn()],
    useEdgesState: (initial: unknown) => [initial, vi.fn(), vi.fn()],
    useReactFlow: () => ({ fitView: vi.fn() })
  };
});

describe('protocolRouteFlow adapter', () => {
  it('builds Client / 网关 / provider zones that are not connectable', () => {
    const nodes = buildProtocolRouteFlowNodes(['openai.chat', 'anthropic.messages'], {
      providerName: 'SophNat'
    });
    expect(nodes.map((node) => node.id)).toEqual([
      'client-group',
      'ingress:openai.chat',
      'ingress:anthropic.messages',
      'gateway',
      'provider-group',
      'upstream:openai.chat',
      'upstream:anthropic.messages'
    ]);
    expect(nodes.find((node) => node.id === 'client-group')?.data.label).toBe('Client');
    expect(nodes.find((node) => node.id === 'gateway')?.data.label).toBe('网关');
    expect(nodes.find((node) => node.id === 'gateway')?.connectable).toBe(false);
    expect(nodes.find((node) => node.id === 'gateway')?.data.modules).toEqual([
      'Auth',
      'Quota',
      'Billing',
      'Trace'
    ]);
    expect(nodes.find((node) => node.id === 'provider-group')?.data.label).toBe('SophNat');
    expect(nodes.find((node) => node.id === 'ingress:openai.chat')?.parentId).toBe('client-group');
    expect(nodes.find((node) => node.id === 'upstream:openai.chat')?.parentId).toBe(
      'provider-group'
    );
    expect(defaultOpenStrategy('openai.chat', 'openai.chat')).toBe('native');
    expect(defaultOpenStrategy('openai.chat', 'anthropic.messages')).toBe('pass');
  });

  it('renders each open business edge as one left-to-right route', () => {
    const edges = buildProtocolRouteFlowEdges({
      edges: [
        { ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat', strategy: 'native' },
        {
          ingressProtocol: 'openai.chat',
          upstreamProtocol: 'anthropic.messages',
          strategy: 'reject'
        }
      ]
    });
    expect(edges).toHaveLength(1);
    expect(edges[0].id).toBe('path:openai.chat->openai.chat:open-route');
    expect(edges[0].source).toBe('ingress:openai.chat');
    expect(edges[0].target).toBe('upstream:openai.chat');
    expect(edges[0].data?.hop).toBe('open-route');
    expect(edges[0].data?.showLabel).toBe(true);
  });

  it('omits reject edges on the canvas unless the pair is emphasized', () => {
    const hidden = buildProtocolRouteFlowEdges({
      edges: [
        {
          ingressProtocol: 'openai.chat',
          upstreamProtocol: 'anthropic.messages',
          strategy: 'reject'
        }
      ]
    });
    expect(hidden).toHaveLength(0);

    const edges = buildProtocolRouteFlowEdges({
      edges: [
        {
          ingressProtocol: 'openai.chat',
          upstreamProtocol: 'anthropic.messages',
          strategy: 'reject'
        }
      ],
      selectedIngress: 'openai.chat',
      selectedUpstream: 'anthropic.messages'
    });
    expect(edges).toHaveLength(1);
    expect(edges[0].data?.hop).toBe('reject-direct');
  });

  it('only allows client protocol to upstream protocol connections', () => {
    expect(
      isValidProtocolFlowConnection({
        source: 'ingress:openai.chat',
        target: 'upstream:openai.chat'
      })
    ).toBe(true);
    expect(
      isValidProtocolFlowConnection({
        source: 'ingress:openai.chat',
        target: 'gateway'
      })
    ).toBe(false);
    expect(
      resolveOpenRouteConnection({
        source: 'ingress:openai.chat',
        target: 'upstream:anthropic.messages',
        sourceHandle: null,
        targetHandle: null
      })
    ).toEqual({
      ingress: 'openai.chat',
      upstream: 'anthropic.messages'
    });
  });

  it('attaches verification status onto the open route edge', () => {
    const verifyByKey = new Map([
      ['openai.chat\0openai.chat', { status: 'failed' as const, message: '缺少通道' }]
    ]);
    const edges = buildProtocolRouteFlowEdges({
      edges: [
        { ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat', strategy: 'native' }
      ],
      verifyByKey
    });
    expect(edges).toHaveLength(1);
    expect(edges[0].data?.verifyStatus).toBe('failed');
    expect(edges[0].className).toContain('protocol-route-flow__edge--verify-failed');
  });

  it('marks flowing open edges while verifying', () => {
    const verifyByKey = new Map([['openai.chat\0openai.chat', { status: 'verifying' as const }]]);
    const edges = buildProtocolRouteFlowEdges({
      edges: [
        { ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat', strategy: 'native' }
      ],
      verifyByKey
    });
    expect(edges[0].animated).toBe(true);
    expect(edges[0].className).toContain('protocol-route-flow__edge--flowing');
    expect(edges[0].data?.verifyStatus).toBe('verifying');
  });
});

describe('ProtocolRouteGraphView', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn()
      }))
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders flow canvas without summary or hint chrome', () => {
    const graph = defaultProtocolRouteGraph('model-1');
    graph.edges = graph.edges.map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
        ? { ...edge, strategy: 'native' }
        : edge
    );

    render(
      <AntdApp>
        <ProtocolRouteGraphView mode="edit" graph={graph} providerName="SophNat" />
      </AntdApp>
    );

    expect(screen.getByLabelText('协议路由流图')).toBeTruthy();
    expect(screen.queryByLabelText('已开通通路')).toBeNull();
    expect(screen.getByText(/右键线路调整策略/)).toBeTruthy();
  });

  it('configures a route through labeled controls without a drag or context menu', () => {
    const onChange = vi.fn();
    render(
      <AntdApp>
        <ProtocolRouteGraphView
          mode="edit"
          graph={{ ...defaultProtocolRouteGraph('model-1'), edges: [] }}
          onChange={onChange}
        />
      </AntdApp>
    );
    const apply = screen.getByRole('button', { name: '应用策略' });
    expect(apply.hasAttribute('disabled')).toBe(true);
    const choose = (label: string, option: string) => {
      fireEvent.mouseDown(screen.getByRole('combobox', { name: label }));
      const item = [
        ...document.querySelectorAll(
          '.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content'
        )
      ].findLast((el) => el.textContent === option);
      expect(item).toBeTruthy();
      fireEvent.click(item!);
    };
    choose('客户端协议', 'OpenAI Chat');
    choose('上游协议', 'OpenAI Chat');
    fireEvent.click(apply);
    expect(
      onChange.mock.calls[0][0].find(
        (edge: { ingressProtocol: string; upstreamProtocol: string }) =>
          edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
      ).strategy
    ).toBe('native');
    choose('通路策略', '拒绝');
    fireEvent.click(apply);
    expect(
      onChange.mock.calls[1][0].find(
        (edge: { ingressProtocol: string; upstreamProtocol: string }) =>
          edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
      ).strategy
    ).toBe('reject');
  });

  it('renders reject legend as a text chip without Ban icon', () => {
    const graph = defaultProtocolRouteGraph('model-1');
    graph.edges = graph.edges.map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
        ? { ...edge, strategy: 'native' }
        : edge
    );

    const { container } = render(
      <AntdApp>
        <ProtocolRouteGraphView mode="readonly" graph={graph} />
      </AntdApp>
    );

    const legend = container.querySelector('.protocol-route-graph__legend');
    expect(legend?.textContent).toContain('拒绝');
    expect(legend?.querySelector('.protocol-route-flow__route-label--reject')?.textContent).toBe(
      '拒绝'
    );
    expect(legend?.querySelector('svg')).toBeNull();
  });

  it('marks the canvas when the graph has no open routes', () => {
    const graph = defaultProtocolRouteGraph('model-1');
    render(
      <AntdApp>
        <ProtocolRouteGraphView mode="edit" graph={graph} />
      </AntdApp>
    );
    const canvas = screen.getByLabelText('协议路由流图');
    expect(canvas.getAttribute('data-no-open-routes')).toBe('true');
    expect(canvas.className).toContain('protocol-route-graph__canvas--no-open-routes');
  });

  it('clears the empty-route mark once a native edge exists', () => {
    const graph = defaultProtocolRouteGraph('model-1');
    graph.edges = graph.edges.map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
        ? { ...edge, strategy: 'native' }
        : edge
    );
    render(
      <AntdApp>
        <ProtocolRouteGraphView mode="edit" graph={graph} verifying />
      </AntdApp>
    );
    expect(screen.getByLabelText('协议路由流图').getAttribute('data-no-open-routes')).toBe('false');
    expect(screen.getByLabelText('协议路由流图').getAttribute('data-verifying')).toBe('true');
    expect(screen.getByText('验证中')).toBeTruthy();
  });

  it('shows highlight summary for the selected route', () => {
    const graph = defaultProtocolRouteGraph('model-1');
    graph.edges = graph.edges.map((edge) =>
      edge.ingressProtocol === 'anthropic.messages' &&
      edge.upstreamProtocol === 'anthropic.messages'
        ? { ...edge, strategy: 'native' }
        : edge
    );

    render(
      <AntdApp>
        <ProtocolRouteGraphView
          mode="highlight"
          graph={graph}
          highlight={{
            ingressProtocol: 'anthropic.messages',
            upstreamProtocol: 'anthropic.messages',
            strategy: 'native'
          }}
        />
      </AntdApp>
    );

    expect(screen.getByLabelText('当前路由').textContent).toContain('Anthropic Messages');
    expect(screen.getByLabelText('当前路由').textContent).toContain('原生');
  });

  it('renders a verify bubble card on the open route after verification', () => {
    const graph = defaultProtocolRouteGraph('model-1');
    graph.edges = graph.edges.map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
        ? { ...edge, strategy: 'native' }
        : edge
    );
    render(
      <AntdApp>
        <ProtocolRouteGraphView
          mode="edit"
          graph={graph}
          gatewayOrigin="https://platform.example.com"
          providerBaseUrl="https://api.z.ai"
          verificationFocus={[{ ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat' }]}
          onDismissVerification={vi.fn()}
          verification={[
            {
              ingressProtocol: 'openai.chat',
              upstreamProtocol: 'openai.chat',
              strategy: 'native',
              status: 'ok',
              code: 'channel_ready',
              message: '上游协议已有启用通道'
            }
          ]}
        />
      </AntdApp>
    );
    expect(screen.getByText('通道就绪')).toBeTruthy();
    expect(screen.getByText('上游协议已有启用通道')).toBeTruthy();
    expect(
      screen.getByText('https://platform.example.com/api/llm/v1/chat/completions')
    ).toBeTruthy();
    expect(screen.getByText('https://api.z.ai/v1/chat/completions')).toBeTruthy();
    expect(screen.getByRole('button', { name: '关闭验证提示' })).toBeTruthy();
  });

  it('scopes verifying bubbles to verificationFocus pairs only', () => {
    const graph = defaultProtocolRouteGraph('model-1');
    graph.edges = graph.edges.map((edge) => {
      if (edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat') {
        return { ...edge, strategy: 'native' as const };
      }
      if (
        edge.ingressProtocol === 'anthropic.messages' &&
        edge.upstreamProtocol === 'anthropic.messages'
      ) {
        return { ...edge, strategy: 'native' as const };
      }
      return edge;
    });
    render(
      <AntdApp>
        <ProtocolRouteGraphView
          mode="edit"
          graph={graph}
          verifying
          verificationFocus={[{ ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat' }]}
          onDismissVerification={vi.fn()}
        />
      </AntdApp>
    );
    expect(screen.getAllByText('验证中')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '关闭验证提示' })).toHaveLength(1);
  });

  it('hides the verify bubble after dismiss clears verificationFocus', () => {
    const graph = defaultProtocolRouteGraph('model-1');
    graph.edges = graph.edges.map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
        ? { ...edge, strategy: 'native' }
        : edge
    );
    const verification = [
      {
        ingressProtocol: 'openai.chat',
        upstreamProtocol: 'openai.chat',
        strategy: 'native' as const,
        status: 'failed' as const,
        code: 'channel_missing',
        message: '上游协议没有启用通道'
      }
    ];
    const { rerender } = render(
      <AntdApp>
        <ProtocolRouteGraphView
          mode="edit"
          graph={graph}
          gatewayOrigin="https://platform.example.com"
          providerBaseUrl="https://api.z.ai"
          verificationFocus={[{ ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat' }]}
          onDismissVerification={vi.fn()}
          verification={verification}
        />
      </AntdApp>
    );
    expect(screen.getByRole('button', { name: '关闭验证提示' })).toBeTruthy();
    expect(screen.getByText('上游协议没有启用通道')).toBeTruthy();
    rerender(
      <AntdApp>
        <ProtocolRouteGraphView
          mode="edit"
          graph={graph}
          gatewayOrigin="https://platform.example.com"
          providerBaseUrl="https://api.z.ai"
          verificationFocus={[]}
          onDismissVerification={vi.fn()}
          verification={verification}
        />
      </AntdApp>
    );
    expect(screen.queryByText('上游协议没有启用通道')).toBeNull();
    expect(screen.queryByRole('button', { name: '关闭验证提示' })).toBeNull();
    // Edge verify coloring + Deny marker remain after the bubble is dismissed.
    expect(document.querySelector('.protocol-route-flow__edge-label--verify-failed')).toBeTruthy();
    expect(document.querySelector('.protocol-route-flow__deny')).toBeTruthy();
    expect(document.querySelector('.protocol-route-flow__deny-text')?.textContent).toBe('Deny');
  });

  it('invokes onDismissVerification when the close button is clicked', () => {
    const graph = defaultProtocolRouteGraph('model-1');
    graph.edges = graph.edges.map((edge) =>
      edge.ingressProtocol === 'openai.chat' && edge.upstreamProtocol === 'openai.chat'
        ? { ...edge, strategy: 'native' }
        : edge
    );
    const onDismissVerification = vi.fn();
    render(
      <AntdApp>
        <ProtocolRouteGraphView
          mode="edit"
          graph={graph}
          verificationFocus={[{ ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat' }]}
          onDismissVerification={onDismissVerification}
          verification={[
            {
              ingressProtocol: 'openai.chat',
              upstreamProtocol: 'openai.chat',
              strategy: 'native',
              status: 'ok',
              code: 'channel_ready',
              message: '上游协议已有启用通道'
            }
          ]}
        />
      </AntdApp>
    );
    fireEvent.click(screen.getByRole('button', { name: '关闭验证提示' }));
    expect(onDismissVerification).toHaveBeenCalledWith('openai.chat', 'openai.chat');
  });
});

import { capabilityMarks } from '@keeco/shared/assets/logos/capabilities';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAuthoringAssistToolSuggestion } from '@keeco/contracts';
import { agentLifecycleApi } from '@keeco/plugins/authoring/client/api/agentLifecycle';
import { type AgentPluginView } from '@keeco/shared/api/types/agentLifecycle';
import { type TenantSkillView } from '@keeco/shared/api';
import { createInitialAgentSpec } from '../model/agentDraftFactory';
import type { PluginBinding } from '@keeco/plugins/agents/client/lifecycle';
import {
  PluginConfigSection,
  applyPluginSelection,
  type PluginConfigSectionProps
} from './PluginConfigSection';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { id: 'test-user', tenantId: 'tenant-1' } })
}));

vi.mock('@keeco/plugins/authoring/client/api/agentLifecycle', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/plugins/authoring/client/api/agentLifecycle')>();
  return { ...actual, agentLifecycleApi: { ...actual.agentLifecycleApi, listMcpTools: vi.fn() } };
});

const hookState = vi.hoisted(() => ({
  bindWorkflow: vi.fn(),
  createWorkflow: vi.fn(),
  unbindWorkflow: vi.fn(),
  workflowsData: undefined as unknown,
  workflowsOptions: vi.fn()
}));

vi.mock('@keeco/shared/hooks', () => ({
  useWorkflows: (options?: { enabled?: boolean }) => {
    hookState.workflowsOptions(options);
    return {
      data: hookState.workflowsData,
      isLoading: false
    };
  },
  useBindAgentWorkflow: () => ({
    isPending: false,
    mutateAsync: hookState.bindWorkflow
  }),
  useUnbindAgentWorkflow: () => ({
    isPending: false,
    mutateAsync: hookState.unbindWorkflow
  }),
  useCreateWorkflow: () => ({
    isPending: false,
    mutateAsync: hookState.createWorkflow
  })
}));
vi.mock('@keeco/plugins/authoring/client/hooks/agentLifecycle', () => ({
  useWorkflows: (options?: { enabled?: boolean }) => {
    hookState.workflowsOptions(options);
    return {
      data: hookState.workflowsData,
      isLoading: false
    };
  },
  useBindAgentWorkflow: () => ({
    isPending: false,
    mutateAsync: hookState.bindWorkflow
  }),
  useUnbindAgentWorkflow: () => ({
    isPending: false,
    mutateAsync: hookState.unbindWorkflow
  }),
  useCreateWorkflow: () => ({
    isPending: false,
    mutateAsync: hookState.createWorkflow
  })
}));

const memoryOperations = [
  'append_message',
  'commit_session',
  'create_session',
  'get_session_visibility',
  'recall_context',
  'set_visibility'
];

const memoryPlugin: AgentPluginView = {
  cordisIdentity: 'cordis:bundled:keeco-memory',
  installationHandle: 'platform-keeco-memory',
  packageKey: 'keeco-memory',
  packageVersion: '1.0.0',
  displayName: '记忆（KeeCoMem）',
  description: '提供会话记忆写入与长期上下文召回',
  projectionDigest: `sha256:${'1'.repeat(64)}`,
  policyReceiptDigest: `sha256:${'3'.repeat(64)}`,
  componentKey: 'memory',
  componentKind: 'builtin',
  pluginKey: 'memory',
  definitionRevisionDigest: `sha256:${'2'.repeat(64)}`,
  interfaceSchemaDigest: `sha256:${'4'.repeat(64)}`,
  operations: memoryOperations,
  protocol: 'builtin'
};

const memoryWriterPlugin: AgentPluginView = {
  ...memoryPlugin,
  componentKey: 'memory-writer',
  pluginKey: 'memory-write',
  definitionRevisionDigest: `sha256:${'a'.repeat(64)}`,
  interfaceSchemaDigest: `sha256:${'b'.repeat(64)}`,
  operations: ['store']
};

const tenantPlugin: AgentPluginView = {
  cordisIdentity: 'cordis:test:weather',
  installationHandle: 'tenant-weather',
  packageKey: 'weather-suite',
  packageVersion: '2.3.0',
  displayName: '天气查询',
  description: '租户自建天气插件',
  projectionDigest: `sha256:${'5'.repeat(64)}`,
  policyReceiptDigest: `sha256:${'6'.repeat(64)}`,
  componentKey: 'weather',
  componentKind: 'builtin',
  pluginKey: 'weather',
  definitionRevisionDigest: `sha256:${'7'.repeat(64)}`,
  interfaceSchemaDigest: `sha256:${'8'.repeat(64)}`,
  operations: ['lookup'],
  protocol: 'builtin'
};

const unsupportedHTTPPlugin: AgentPluginView = {
  ...tenantPlugin,
  installationHandle: 'tenant-http-weather',
  componentKey: 'weather-http',
  componentKind: 'http_toolset',
  pluginKey: 'weather-http',
  protocol: 'http'
};

const officePlugin: AgentPluginView = {
  cordisIdentity: 'cordis:bundled:office',
  ...tenantPlugin,
  installationHandle: 'office-installation',
  packageKey: 'keeco-office',
  packageVersion: '1.1.0',
  displayName: 'KeeCo-Office',
  componentKey: 'office',
  componentKind: 'builtin',
  pluginKey: 'keeco-office',
  operations: ['create', 'inspect'],
  protocol: 'builtin'
};

const existingSkill: TenantSkillView = {
  id: 'tenant-summary-skill',
  tenantId: 'tenant-1',
  name: '总结技能',
  description: '现有技能目录项',
  status: 'active',
  catalogSource: 'platform',
  latestRevisionId: 'tenant-summary-skill-revision',
  latestRevisionNumber: 1,
  latestRevisionDigest: `sha256:${'9'.repeat(64)}`,
  latestPublicationDigest: `sha256:${'8'.repeat(64)}`,
  latestRevisionStatus: 'ready',
  latestRevisionRevoked: false,
  operations: ['summarize'],
  createdAt: '2026-07-31T00:00:00Z',
  updatedAt: '2026-07-31T00:00:00Z'
};

const spec = createInitialAgentSpec({
  key: 'marketplace-agent',
  name: '插件市场智能体',
  goal: '验证平台插件安装契约',
  sandbox: true
});

beforeEach(() => {
  vi.mocked(agentLifecycleApi.listMcpTools).mockResolvedValue([]);
  hookState.bindWorkflow.mockReset();
  hookState.bindWorkflow.mockResolvedValue({});
  hookState.createWorkflow.mockReset();
  hookState.unbindWorkflow.mockReset();
  hookState.unbindWorkflow.mockResolvedValue({});
  hookState.workflowsOptions.mockReset();
  hookState.workflowsData = [
    {
      id: 'workflow-1',
      name: '报销工作流',
      description: '处理报销',
      version: 1
    }
  ];
  window.localStorage.clear();
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches: String(query).includes('min-width'),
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

function renderSection(
  onChange = vi.fn(),
  skills: TenantSkillView[] = [],
  workflow?: { currentAgentId?: string; boundWorkflowId?: string },
  extra?: Partial<
    Pick<PluginConfigSectionProps, 'hideHeader' | 'hideWorkflow' | 'simple' | 'spec'>
  >,
  plugins: AgentPluginView[] = [tenantPlugin, memoryPlugin]
) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <AntApp>
          <PluginConfigSection
            spec={extra?.spec ?? spec}
            tenantId="tenant-1"
            studioStorageKey="marketplace-agent"
            currentAgentId={workflow?.currentAgentId}
            boundWorkflowId={workflow?.boundWorkflowId}
            plugins={plugins}
            skills={skills}
            simple={extra?.simple}
            hideHeader={extra?.hideHeader}
            hideWorkflow={extra?.hideWorkflow}
            onPluginCatalogRequest={vi.fn()}
            onChange={onChange}
          />
        </AntApp>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return onChange;
}

describe('PluginConfigSection', () => {
  it('uses the installed plugin picker without restoring the retired composition editor', () => {
    const { unmount } = render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <AntApp>
            <PluginConfigSection
              spec={spec}
              tenantId="tenant-1"
              studioStorageKey="new-agent"
              plugins={[]}
              skills={[]}
              hideWorkflow
              onPluginCatalogRequest={vi.fn()}
              onChange={vi.fn()}
            />
          </AntApp>
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(screen.getByRole('button', { name: '选择已安装插件' }).hasAttribute('disabled')).toBe(
      false
    );
    expect(screen.queryByRole('button', { name: '先保存智能体' })).toBeNull();
    unmount();

    renderSection(vi.fn(), [], { currentAgentId: 'agent-1' });
    expect(screen.getByRole('button', { name: '选择已安装插件' }).hasAttribute('disabled')).toBe(
      false
    );
    expect(screen.queryByRole('button', { name: '配置插件' })).toBeNull();
  });

  it('loads a bound workflow name without assuming cached response shape', () => {
    hookState.workflowsData = {
      data: [{ id: 'workflow-1', name: '报销工作流', version: 1 }]
    };

    renderSection(vi.fn(), [], {
      currentAgentId: 'agent-1',
      boundWorkflowId: 'workflow-1'
    });

    expect(screen.getByText('workflow-1')).toBeTruthy();
    expect(
      hookState.workflowsOptions.mock.calls.some(([options]) => options?.enabled === true)
    ).toBe(true);
  });

  it('retries a failed binding with the existing template copy', async () => {
    const workflow = { id: 'copied-workflow', name: '审批副本', version: 1 };
    hookState.createWorkflow.mockImplementationOnce(async () => {
      hookState.workflowsData = [workflow];
      return workflow;
    });
    hookState.bindWorkflow.mockRejectedValueOnce(new Error('请重试绑定'));
    renderSection(vi.fn(), [], { currentAgentId: 'agent-1' });

    fireEvent.click(screen.getByRole('button', { name: '添加工作流' }));
    fireEvent.click(screen.getByRole('tab', { name: '模板市场' }));
    fireEvent.click(screen.getByRole('button', { name: /空白工作流.*复制并选用/ }));
    expect(await screen.findByText('请重试绑定')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '添加工作流' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /审批副本.*选用/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '添加工作流' })).toBeNull());

    const binding = { agentId: 'agent-1', workflowId: workflow.id };
    expect(hookState.bindWorkflow.mock.calls).toEqual([[binding], [binding]]);
    expect(hookState.createWorkflow).toHaveBeenCalledTimes(1);
  });

  it('shows every active installed plugin component in one canonical catalog', () => {
    renderSection();

    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    expect(screen.getByText('天气查询')).toBeTruthy();
    expect(screen.getByText('记忆（KeeCoMem）')).toBeTruthy();
  });

  it('does not advertise protocol records as Cordis plugins', () => {
    renderSection(vi.fn(), [], undefined, undefined, [
      officePlugin,
      { ...tenantPlugin, cordisIdentity: undefined }
    ]);
    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    expect(screen.getByText('KeeCo-Office')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /天气查询/ })).toBeNull();
  });

  it('hides HTTP toolsets until a governed executor is available', () => {
    renderSection(vi.fn(), [], undefined, undefined, [
      tenantPlugin,
      unsupportedHTTPPlugin,
      memoryPlugin
    ]);

    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    expect(screen.getByText('天气查询')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /天气查询/ })).toHaveLength(1);
  });

  it('selects an installed builtin Office component with its exact release pins', () => {
    const onChange = renderSection(vi.fn(), [], undefined, undefined, [
      tenantPlugin,
      officePlugin,
      unsupportedHTTPPlugin
    ]);

    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    expect(screen.getByText('KeeCo-Office')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /天气查询/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /KeeCo-Office/ }));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginBindings: expect.arrayContaining([
          expect.objectContaining({
            pluginDependencyId: 'keeco-office',
            operations: ['create', 'inspect']
          })
        ]),
        dependencyRequirements: expect.arrayContaining([
          {
            id: 'keeco-office',
            kind: 'plugin',
            revisionDigest: officePlugin.definitionRevisionDigest
          },
          {
            id: 'office-installation',
            kind: 'plugin',
            revisionDigest: officePlugin.projectionDigest
          }
        ])
      })
    );
  });

  it('selects KeeCoMem through its exact package projection and component contract', () => {
    const onChange = renderSection();

    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    fireEvent.click(screen.getByRole('button', { name: /记忆（KeeCoMem）/ }));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginBindings: expect.arrayContaining([
          {
            id: 'plugin-memory',
            pluginDependencyId: 'memory',
            packageSource: {
              installationHandle: memoryPlugin.installationHandle,
              componentKey: memoryPlugin.componentKey
            },
            operations: memoryOperations
          }
        ]),
        dependencyRequirements: expect.arrayContaining([
          {
            id: 'memory',
            kind: 'plugin',
            revisionDigest: memoryPlugin.definitionRevisionDigest
          },
          {
            id: 'platform-keeco-memory',
            kind: 'plugin',
            revisionDigest: memoryPlugin.projectionDigest
          }
        ])
      })
    );
  });

  it('keeps a shared exact plugin package pin while another component still uses it', () => {
    const onChange = vi.fn();
    const selectedSpec = {
      ...spec,
      pluginBindings: [
        { id: 'plugin-memory', pluginDependencyId: 'memory', operations: ['recall_context'] },
        {
          id: 'plugin-memory-write',
          pluginDependencyId: 'memory-write',
          operations: ['store']
        }
      ],
      dependencyRequirements: [
        ...spec.dependencyRequirements,
        {
          id: 'memory',
          kind: 'plugin' as const,
          revisionDigest: memoryPlugin.definitionRevisionDigest
        },
        {
          id: 'memory-write',
          kind: 'plugin' as const,
          revisionDigest: memoryWriterPlugin.definitionRevisionDigest
        },
        {
          id: memoryPlugin.installationHandle,
          kind: 'plugin' as const,
          revisionDigest: memoryPlugin.projectionDigest
        }
      ]
    };
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <AntApp>
            <PluginConfigSection
              spec={selectedSpec}
              tenantId="tenant-1"
              studioStorageKey="marketplace-agent"
              plugins={[memoryPlugin, memoryWriterPlugin]}
              skills={[]}
              hideWorkflow
              onPluginCatalogRequest={vi.fn()}
              onChange={onChange}
            />
          </AntApp>
        </MemoryRouter>
      </QueryClientProvider>
    );

    const selectedTag = screen.getAllByText('记忆（KeeCoMem）')[0]?.closest('.ant-tag');
    expect(selectedTag?.getAttribute('title')).toBeNull();
    const close = selectedTag?.querySelector<HTMLElement>('.ant-tag-close-icon');
    expect(close).toBeTruthy();
    fireEvent.click(close!);

    const updated = onChange.mock.calls[0][0];
    expect(updated.pluginBindings).toEqual([
      expect.objectContaining({ pluginDependencyId: 'memory-write' })
    ]);
    expect(updated.dependencyRequirements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: memoryPlugin.installationHandle,
          kind: 'plugin',
          revisionDigest: memoryPlugin.projectionDigest
        }),
        expect.objectContaining({ id: 'memory-write', kind: 'plugin' })
      ])
    );
    expect(updated.dependencyRequirements).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'memory', kind: 'plugin' })])
    );
  });

  it('pins a Skill as an executable instruction dependency without a plugin provider', () => {
    const onChange = renderSection(vi.fn(), [existingSkill]);

    fireEvent.click(screen.getByRole('button', { name: '技能市场' }));
    expect(screen.getByText('总结技能')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /总结技能/ }));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginBindings: [],
        dependencyRequirements: expect.arrayContaining([
          {
            id: existingSkill.id,
            kind: 'skill',
            revisionDigest: existingSkill.latestPublicationDigest
          }
        ])
      })
    );
  });

  it('uses the Agent relation as the only workflow source of truth after creation', () => {
    window.localStorage.setItem('tlaic.agent-studio.workflow:marketplace-agent', 'workflow-stale');

    renderSection(vi.fn(), [], {
      currentAgentId: 'agent-1',
      boundWorkflowId: 'workflow-1'
    });

    expect(screen.getByText('报销工作流')).toBeTruthy();
    expect(screen.queryByText('workflow-stale')).toBeNull();
    expect(window.localStorage.getItem('tlaic.agent-studio.workflow:marketplace-agent')).toBeNull();
  });

  it('clears the explicit Agent-to-Workflow relation through the binding API', async () => {
    renderSection(vi.fn(), [], {
      currentAgentId: 'agent-1',
      boundWorkflowId: 'workflow-1'
    });

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    await waitFor(() =>
      expect(hookState.unbindWorkflow).toHaveBeenCalledWith({ agentId: 'agent-1' })
    );
    expect(hookState.bindWorkflow).not.toHaveBeenCalled();
  });
});

describe('plugin binding revision safety', () => {
  it('does not infer a legacy installation from a narrowed search and saves an explicit choice', () => {
    const legacy = structuredClone(spec);
    legacy.pluginBindings = [
      { id: 'plugin-weather', pluginDependencyId: 'weather', operations: ['lookup'] }
    ];
    const other = {
      ...tenantPlugin,
      installationHandle: 'other-weather',
      displayName: '另一安装',
      description: '另一安装'
    };
    const change = renderSection(vi.fn(), [], undefined, { spec: legacy }, [tenantPlugin, other]);
    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    fireEvent.change(screen.getByRole('textbox', { name: '搜索可绑定能力' }), {
      target: { value: '另一' }
    });
    const choice = screen.getByRole('button', { name: /另一安装/ });
    expect(choice.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(choice);
    expect(change.mock.lastCall?.[0].pluginBindings).toEqual([
      {
        id: 'plugin-weather',
        pluginDependencyId: 'weather',
        operations: ['lookup'],
        packageSource: { installationHandle: 'other-weather', componentKey: 'weather' }
      }
    ]);
  });
  it('selects one installed component and removes only its old projection when switching installations', () => {
    const second = { ...tenantPlugin, installationHandle: 'second-weather' };
    const resources = [tenantPlugin, second].map((plugin) => ({
      projectId: `${plugin.installationHandle}:${plugin.componentKey}`,
      dependencyId: plugin.pluginKey,
      name: plugin.displayName,
      description: '',
      operations: plugin.operations,
      available: true,
      revisionDigest: plugin.definitionRevisionDigest,
      plugin
    }));
    const first = applyPluginSelection(spec, 'plugin', [resources[0]!.projectId], resources);
    const next = applyPluginSelection(first, 'plugin', [resources[1]!.projectId], resources);
    expect(
      next.pluginBindings.filter((binding) => binding.pluginDependencyId === 'weather')
    ).toEqual([
      {
        id: 'plugin-weather',
        pluginDependencyId: 'weather',
        operations: ['lookup'],
        packageSource: { installationHandle: 'second-weather', componentKey: 'weather' }
      }
    ]);
    expect(
      next.dependencyRequirements.some((dep) => dep.id === tenantPlugin.installationHandle)
    ).toBe(false);
    expect(next.dependencyRequirements.some((dep) => dep.id === second.installationHandle)).toBe(
      true
    );
    expect(() =>
      applyPluginSelection(
        spec,
        'plugin',
        resources.map((resource) => resource.projectId),
        resources
      )
    ).toThrow('只能选择一个安装');
  });
  const resource = {
    projectId: 'tenant-weather:weather',
    dependencyId: 'weather',
    name: '天气查询',
    description: '',
    operations: ['lookup', 'write'],
    available: true,
    revisionDigest: tenantPlugin.definitionRevisionDigest,
    plugin: tenantPlugin
  };
  it('retains unavailable existing bindings when adding another tool', () => {
    const current = structuredClone(spec);
    current.pluginBindings = [
      { id: 'plugin-missing', pluginDependencyId: 'missing', operations: ['read'] }
    ];
    current.dependencyRequirements.push({
      id: 'missing',
      kind: 'plugin',
      revisionDigest: 'sha256:' + 'e'.repeat(64)
    });
    const next = applyPluginSelection(current, 'plugin', ['missing', 'weather'], [resource]);
    expect(next.pluginBindings).toContainEqual(current.pluginBindings[0]);
    expect(next.dependencyRequirements).toContainEqual(current.dependencyRequirements.at(-1));
  });
  it('repins explicitly without unbinding or broadening operations', () => {
    const current = structuredClone(spec);
    current.pluginBindings = [
      { id: 'plugin-weather', pluginDependencyId: 'weather', operations: ['lookup'] }
    ];
    current.dependencyRequirements.push({
      id: 'weather',
      kind: 'plugin',
      revisionDigest: 'sha256:' + 'e'.repeat(64)
    });
    expect(
      applyPluginSelection(current, 'plugin', ['weather'], [resource]).dependencyRequirements
    ).toEqual(current.dependencyRequirements);
    const updated = applyPluginSelection(current, 'plugin', ['weather'], [resource], ['weather']);
    expect(updated.pluginBindings).toEqual(
      current.pluginBindings.map((binding) => ({
        ...binding,
        packageSource: {
          installationHandle: tenantPlugin.installationHandle,
          componentKey: tenantPlugin.componentKey
        }
      }))
    );
    expect(updated.dependencyRequirements).toContainEqual({
      id: 'weather',
      kind: 'plugin',
      revisionDigest: resource.revisionDigest
    });
  });
  it('keeps basic tool selection without version controls in the simple studio', () => {
    renderSection(vi.fn(), [], undefined, { simple: true }, [tenantPlugin]);
    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    expect(screen.getByRole('button', { name: /天气查询/ })).toBeTruthy();
    expect(screen.queryByText(/更新至当前安装版本|固定版本/)).toBeNull();
  });
  it('keeps authorized MCP tools separate from Cordis plugins and searchable', async () => {
    vi.mocked(agentLifecycleApi.listMcpTools).mockResolvedValue([
      { ...tenantPlugin, cordisIdentity: undefined, protocol: 'mcp', componentKind: 'mcp_server' }
    ]);
    const onChange = renderSection(vi.fn(), [], undefined, undefined, [tenantPlugin, officePlugin]);
    fireEvent.click(screen.getByRole('button', { name: '选择 MCP' }));
    const mcpOption = await screen.findByRole('button', { name: /天气查询/ });
    expect(mcpOption.querySelector('img')?.getAttribute('src')).toBe(capabilityMarks.mcp);
    expect(screen.queryByRole('button', { name: /KeeCo-Office/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /天气查询/ }));
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginBindings: expect.arrayContaining([
          expect.objectContaining({ id: 'mcp-weather', operations: ['lookup'] })
        ])
      })
    );
    fireEvent.change(screen.getByLabelText('搜索可绑定能力'), { target: { value: '不存在' } });
    expect(screen.getByText('没有匹配的能力')).toBeTruthy();
  });
});

describe('PluginConfigSection tool permission segment', () => {
  function selectedSpec(operations: string[]) {
    return {
      ...spec,
      pluginBindings: [
        ...spec.pluginBindings,
        {
          id: 'plugin-keeco-office',
          pluginDependencyId: 'keeco-office',
          packageSource: {
            installationHandle: officePlugin.installationHandle,
            componentKey: officePlugin.componentKey
          },
          operations
        }
      ],
      dependencyRequirements: [
        ...spec.dependencyRequirements,
        {
          id: 'keeco-office',
          kind: 'plugin' as const,
          revisionDigest: officePlugin.definitionRevisionDigest
        }
      ]
    };
  }

  it('narrows an already-selected plugin behind the explicit double confirmation', async () => {
    const narrowedSpec = selectedSpec(['create', 'inspect']);
    const onChange = renderSection(vi.fn(), [], undefined, { spec: narrowedSpec }, [officePlugin]);
    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    const entry = await screen.findByRole('button', { name: /KeeCo-Office/ });
    expect(within(entry).getByText('内置')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /操作权限/ }));
    const inspectBox = await screen.findByRole('checkbox', { name: 'inspect' });
    expect(inspectBox.hasAttribute('disabled')).toBe(false);
    fireEvent.click(inspectBox);
    expect(await screen.findByText('已装实例将按收窄后操作执行，收窄立即生效。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认收窄' }));
    await waitFor(() =>
      expect(
        onChange.mock.calls
          .at(-1)?.[0]
          ?.pluginBindings.find(
            (binding: PluginBinding) => binding.pluginDependencyId === 'keeco-office'
          )?.operations
      ).toEqual(['create'])
    );
  });

  it('locks widening: operations outside the binding set are disabled', async () => {
    renderSection(vi.fn(), [], undefined, { spec: selectedSpec(['create']) }, [officePlugin]);
    fireEvent.click(screen.getByRole('button', { name: '选择已安装插件' }));
    fireEvent.click(screen.getByRole('button', { name: /操作权限/ }));
    const createBox = await screen.findByRole('checkbox', { name: 'create' });
    const inspectBox = await screen.findByRole('checkbox', { name: 'inspect' });
    expect(createBox.hasAttribute('disabled')).toBe(false);
    expect(inspectBox.hasAttribute('disabled')).toBe(true);
  });

  it('renders AI tool suggestions as dashed chips and writes only through 加入', async () => {
    const onChange = vi.fn();
    const suggestions: AgentAuthoringAssistToolSuggestion[] = [
      { kind: 'plugin', id: 'keeco-office', label: 'KeeCo-Office', sourceBadge: '内置' },
      { kind: 'mcp', id: 'not-installed', label: '未安装能力', sourceBadge: 'MCP' }
    ];
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <AntApp>
            <PluginConfigSection
              spec={spec}
              tenantId="tenant-1"
              studioStorageKey="marketplace-agent"
              plugins={[officePlugin]}
              skills={[]}
              aiToolSuggestions={suggestions}
              onPluginCatalogRequest={vi.fn()}
              onChange={onChange}
            />
          </AntApp>
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(screen.getByText('AI 建议')).toBeTruthy();
    expect(screen.getByText('内置')).toBeTruthy();

    const joinButtons = screen.getAllByRole('button', { name: /加入|未安装/ });
    expect(joinButtons).toHaveLength(2);
    const join = joinButtons.find((button) => button.textContent === '加入')!;
    fireEvent.click(join);
    await waitFor(() =>
      expect(
        onChange.mock.calls
          .at(-1)?.[0]
          ?.pluginBindings.some(
            (binding: PluginBinding) => binding.pluginDependencyId === 'keeco-office'
          )
      ).toBe(true)
    );
  });
});

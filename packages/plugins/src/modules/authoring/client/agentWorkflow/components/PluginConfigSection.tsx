import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  App,
  Button,
  Checkbox,
  Drawer,
  Empty,
  Space,
  Tag,
  Typography
} from '@keeco/components/basic';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import {
  assetLocalization,
  assetSearchText,
  type AgentAuthoringAssistToolSuggestion,
  type AssetLocalization
} from '@keeco/contracts';
import type {
  AgentSpec,
  DependencyRequirement,
  PluginBinding
} from '@keeco/plugins/agents/client/lifecycle';
import { agentLifecycleApi } from '@keeco/plugins/authoring/client/api/agentLifecycle';
import { type AgentPluginView } from '@keeco/shared/api/types/agentLifecycle';
import { type TenantSkillView } from '@keeco/shared/api';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import {
  useBindAgentWorkflow,
  useUnbindAgentWorkflow,
  useWorkflows
} from '@keeco/plugins/authoring/client/hooks/agentLifecycle';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ChevronDown, ChevronRight, Code2, Compass, GitBranch, Sparkles, X } from 'lucide-react';
import { SpectrumIcon, spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { useEffect, useMemo, useState } from 'react';
import { PluginIdentity, PluginStatus } from '@keeco/components/advanced/PluginVisual';
import { applyConversationalPluginBindings } from '../model/conversationalTemplate';
import { pluginInstallationLabel } from '../model/pluginInstallationLabel';
import { ConnectorConfigRow } from './ConnectorConfigRow';
import { WorkflowPickerDrawer } from './WorkflowPickerDrawer';

const { Text } = Typography;

export type PluginSource = 'plugin' | 'skill';
type BindingSource = PluginSource | 'mcp';
type PickerSource = 'owned' | 'market';

const WORKFLOW_STORAGE_PREFIX = 'tlaic.agent-studio.workflow:';

export interface PluginConfigSectionProps {
  spec: AgentSpec;
  tenantId: string;
  /** Temporary storage key used only before a new Agent exists. */
  studioStorageKey: string;
  currentAgentId?: string;
  /** Canonical server-side relation for an existing Agent. */
  boundWorkflowId?: string;
  draftWorkflowId?: string;
  onDraftWorkflowChange?: (workflowId?: string) => void;
  plugins: AgentPluginView[];
  skills: TenantSkillView[];
  pluginsLoading?: boolean;
  skillsLoading?: boolean;
  disabled?: boolean;
  workflowEditorHref?: (workflowId?: string) => string;
  /** Hide workflow bind row (sandbox-package Workspace). */
  hideWorkflow?: boolean;
  /** Hide the section heading when embedded in another configuration card. */
  hideHeader?: boolean;
  /** Omit legacy composition management on the conversational studio. */
  simple?: boolean;
  /** Compact tiles for wide pages; rows stay the workbench sidebar layout. */
  layout?: 'rows' | 'tiles' | 'compact' | 'declaration';
  /** Limit the embedded section to specific source types. */
  sources?: PluginSource[];
  /** ✦ AI 建议工具: rendered as chips; joining goes through applyPluginSelection only. */
  aiToolSuggestions?: readonly AgentAuthoringAssistToolSuggestion[];
  onPluginCatalogRequest: (source: PluginSource) => void;
  onChange: (spec: AgentSpec) => void;
}

export function readStoredWorkflowId(studioStorageKey: string) {
  if (typeof window === 'undefined') return undefined;
  try {
    return (
      localStorage.getItem(`${WORKFLOW_STORAGE_PREFIX}${studioStorageKey}`)?.trim() || undefined
    );
  } catch {
    return undefined;
  }
}

export function writeStoredWorkflowId(studioStorageKey: string, workflowId?: string) {
  if (typeof window === 'undefined') return;
  try {
    const key = `${WORKFLOW_STORAGE_PREFIX}${studioStorageKey}`;
    if (!workflowId) {
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, workflowId);
  } catch {
    // ignore quota / private mode
  }
}

function normalizeDependencyId(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function bindingIdFor(kind: BindingSource, projectId: string) {
  const base = normalizeDependencyId(`${kind}-${projectId}`);
  return base || `${kind}-binding`;
}

function selectedPluginIds(spec: AgentSpec, kind: BindingSource) {
  if (kind === 'skill') {
    return spec.dependencyRequirements
      .filter((dependency) => dependency.kind === 'skill')
      .map((dependency) => dependency.id);
  }
  const prefix = `${kind}-`;
  return spec.pluginBindings
    .filter((binding) => binding.id.startsWith(prefix))
    .map(bindingSelectionId);
}

function bindingSelectionId(binding: PluginBinding) {
  return binding.packageSource
    ? `${binding.packageSource.installationHandle}:${binding.packageSource.componentKey}`
    : binding.pluginDependencyId;
}

interface PluginCatalogResource extends Omit<AssetLocalization, 'name' | 'description'> {
  projectId: string;
  dependencyId: string;
  name: string;
  description: string;
  operations: string[];
  revisionDigest?: string;
  available: boolean;
  catalogSource?: 'tenant' | 'platform';
  plugin?: AgentPluginView;
}

function pluginResource(item: AgentPluginView): PluginCatalogResource {
  return {
    projectId: `${item.installationHandle}:${item.componentKey}`,
    dependencyId: item.pluginKey,
    ...assetLocalization(item),
    name: assetDisplayView(item).displayName,
    description: assetDisplayView(item).description,
    operations: item.operations,
    revisionDigest: item.definitionRevisionDigest,
    available:
      item.selectable !== false && Boolean(item.projectionDigest && item.definitionRevisionDigest),
    plugin: item
  };
}

function skillResource(item: TenantSkillView): PluginCatalogResource {
  return {
    projectId: item.id,
    dependencyId: item.id,
    ...assetLocalization(item),
    name: assetDisplayView(item).name,
    description: assetDisplayView(item).description,
    operations: item.operations ?? [],
    revisionDigest: item.latestPublicationDigest,
    available:
      item.status === 'active' &&
      item.latestRevisionStatus === 'ready' &&
      !item.latestRevisionRevoked &&
      Boolean(item.latestPublicationDigest),
    catalogSource: item.catalogSource
  };
}

function applySkillSelection(
  spec: AgentSpec,
  selectedIds: string[],
  projects: PluginCatalogResource[]
): AgentSpec {
  const selected = selectedIds.flatMap((id) => {
    const project = projects.find((candidate) => candidate.projectId === id);
    const existing = spec.dependencyRequirements.find(
      (dependency) => dependency.kind === 'skill' && dependency.id === id
    );
    if (existing) return [existing];
    return project?.available && project.revisionDigest
      ? [{ id: project.projectId, kind: 'skill' as const, revisionDigest: project.revisionDigest }]
      : [];
  });
  // Older drafts represented Skills as plugin tools. Drop that invalid binding
  // when the user changes the Skill selection; Skills are instruction pins.
  const legacyBindings = spec.pluginBindings.filter((binding) => binding.id.startsWith('skill-'));
  const legacyIds = new Set(legacyBindings.map((binding) => binding.pluginDependencyId));
  return applyConversationalPluginBindings({
    ...spec,
    pluginBindings: spec.pluginBindings.filter((binding) => !binding.id.startsWith('skill-')),
    dependencyRequirements: [
      ...spec.dependencyRequirements.filter(
        (dependency) =>
          dependency.kind !== 'skill' &&
          !(dependency.kind === 'plugin' && legacyIds.has(dependency.id))
      ),
      ...selected
    ]
  });
}

function projectByDependencyId(projects: PluginCatalogResource[], dependencyId: string) {
  const exact = projects.find((project) => project.projectId === dependencyId);
  if (exact) return exact;
  const matches = projects.filter(
    (project) =>
      project.projectId === dependencyId ||
      project.projectId.toLowerCase() === dependencyId ||
      normalizeDependencyId(project.projectId) === dependencyId ||
      project.dependencyId === dependencyId
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function pluginDisplayName(
  kind: BindingSource,
  dependencyId: string,
  project?: PluginCatalogResource
) {
  if (project?.plugin?.displayName.trim()) return project.plugin.displayName;
  if (project?.name.trim()) return project.name;
  if (dependencyId.trim().toLowerCase() === 'memory') return '记忆（LinkeeMem）';
  return kind === 'skill' ? '已配置技能' : kind === 'mcp' ? '已配置 MCP 工具' : '已配置插件';
}

export function applyPluginSelection(
  spec: AgentSpec,
  kind: BindingSource,
  selectedIds: string[],
  projects: PluginCatalogResource[],
  refreshIds: string[] = []
): AgentSpec {
  const selectionKey = (id: string) => projectByDependencyId(projects, id)?.projectId ?? id;
  const selected = new Set(selectedIds.map(selectionKey));
  const removed = spec.pluginBindings.filter(
    (binding) =>
      binding.id.startsWith(kind + '-') && !selected.has(selectionKey(bindingSelectionId(binding)))
  );
  const nextBindings: PluginBinding[] = spec.pluginBindings.filter(
    (binding) => !removed.includes(binding)
  );
  const removedIds = new Set(removed.map((binding) => binding.pluginDependencyId));
  const retainedHandles = new Set(
    nextBindings.map(
      (binding) =>
        binding.packageSource?.installationHandle ??
        projectByDependencyId(projects, bindingSelectionId(binding))?.plugin?.installationHandle
    )
  );
  for (const binding of removed) {
    const handle =
      binding.packageSource?.installationHandle ??
      projectByDependencyId(projects, bindingSelectionId(binding))?.plugin?.installationHandle;
    if (handle && !retainedHandles.has(handle)) removedIds.add(handle);
  }
  const dependencies: DependencyRequirement[] = spec.dependencyRequirements.filter(
    (dependency) =>
      dependency.kind !== 'plugin' ||
      !removedIds.has(dependency.id) ||
      nextBindings.some((binding) => binding.pluginDependencyId === dependency.id)
  );
  function pin(id: string, revisionDigest: string) {
    const index = dependencies.findIndex((item) => item.kind === 'plugin' && item.id === id);
    const value: DependencyRequirement = { id, kind: 'plugin', revisionDigest };
    if (index < 0) dependencies.push(value);
    else dependencies[index] = value;
  }
  const refreshHandles = new Set(
    refreshIds
      .map((id) => projectByDependencyId(projects, id)?.plugin?.installationHandle)
      .filter(Boolean)
  );
  for (const dependencyId of selectedIds) {
    const existing = nextBindings.find(
      (binding) => selectionKey(bindingSelectionId(binding)) === selectionKey(dependencyId)
    );
    // Catalog refreshes must not silently unbind unavailable tools or repin other selections.
    if (
      existing &&
      !refreshIds.includes(dependencyId) &&
      !refreshHandles.has(projectByDependencyId(projects, dependencyId)?.plugin?.installationHandle)
    )
      continue;
    const project = projectByDependencyId(projects, dependencyId);
    if (!project?.available || !project.revisionDigest) continue;
    if (
      !existing &&
      nextBindings.some((binding) => binding.pluginDependencyId === project.dependencyId)
    ) {
      throw new Error('同一插件只能选择一个安装');
    }
    const binding: PluginBinding = {
      id: existing?.id ?? bindingIdFor(kind, project.dependencyId),
      pluginDependencyId: project.dependencyId,
      ...(project.plugin
        ? {
            packageSource: {
              installationHandle: project.plugin.installationHandle,
              componentKey: project.plugin.componentKey
            }
          }
        : {}),
      // Updating a version never widens the operations the user selected.
      operations: existing ? [...existing.operations] : [...project.operations]
    };
    if (existing) nextBindings[nextBindings.indexOf(existing)] = binding;
    else nextBindings.push(binding);
    pin(project.dependencyId, project.revisionDigest);
    if (project.plugin?.installationHandle && project.plugin.projectionDigest) {
      pin(project.plugin.installationHandle, project.plugin.projectionDigest);
    }
  }
  return applyConversationalPluginBindings(
    {
      ...spec,
      pluginBindings: nextBindings,
      dependencyRequirements: dependencies
    },
    projects.map((project) => ({
      bindingId: bindingIdFor(kind, project.dependencyId),
      name: project.name,
      description: project.description
    }))
  );
}

/**
 * Operation-narrowing write path: replaces one binding's operations with the
 * user-narrowed set (a strict subset of the catalog operations the binding
 * started from) and re-syncs the AgentStep tools. Narrowing only — callers
 * gate widening; version refreshes never widen (applyPluginSelection keeps
 * existing operations).
 */
export function applyBindingOperations(
  spec: AgentSpec,
  kind: BindingSource,
  selectionId: string,
  operations: string[],
  projects: PluginCatalogResource[]
): AgentSpec {
  const project = projectByDependencyId(projects, selectionId);
  const targetId = project?.dependencyId ?? selectionId;
  const pluginBindings = spec.pluginBindings.map((binding) =>
    binding.pluginDependencyId === targetId ? { ...binding, operations: [...operations] } : binding
  );
  return applyConversationalPluginBindings(
    { ...spec, pluginBindings },
    projects.map((project) => ({
      bindingId: bindingIdFor(kind, project.dependencyId),
      name: project.name,
      description: project.description
    }))
  );
}

export function PluginConfigSection({
  spec,
  tenantId,
  studioStorageKey,
  currentAgentId,
  boundWorkflowId,
  draftWorkflowId,
  onDraftWorkflowChange,
  plugins,
  skills,
  pluginsLoading,
  skillsLoading,
  disabled,
  workflowEditorHref,
  hideWorkflow = false,
  hideHeader = false,
  simple = false,
  layout = 'rows',
  sources = ['skill', 'plugin'],
  aiToolSuggestions,
  onPluginCatalogRequest,
  onChange
}: PluginConfigSectionProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message, modal } = App.useApp();

  const [picker, setPicker] = useState<{ kind: PluginSource; source: PickerSource }>();
  /** Per-project operation-narrowing editor state inside the picker. */
  const [narrowing, setNarrowing] = useState<Record<string, { open: boolean; checked?: string[] }>>(
    {}
  );
  const [mcpTools, setMcpTools] = useState<AgentPluginView[]>([]);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpError, setMcpError] = useState(false);
  const [pluginProtocol, setPluginProtocol] = useState<'all' | 'mcp'>('all');
  const [search, setSearch] = useState('');
  const [workflowPickerOpen, setWorkflowPickerOpen] = useState(false);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | undefined>(() =>
    onDraftWorkflowChange
      ? draftWorkflowId
      : currentAgentId
        ? boundWorkflowId?.trim() || undefined
        : readStoredWorkflowId(studioStorageKey)
  );
  const workflowsQuery = useWorkflows({
    enabled: !hideWorkflow && (workflowPickerOpen || Boolean(selectedWorkflowId))
  });
  const bindWorkflow = useBindAgentWorkflow();
  const unbindWorkflow = useUnbindAgentWorkflow();
  const workflowMutationPending = bindWorkflow.isPending || unbindWorkflow.isPending;

  useEffect(() => {
    // Deferred mode (onDraftWorkflowChange): the visible selection always
    // tracks the page's pending value — the server row only catches up on
    // save. Immediate mode keeps the legacy bind/unbind mutation contract.
    if (onDraftWorkflowChange) {
      setSelectedWorkflowId(draftWorkflowId);
      return;
    }
    if (currentAgentId) {
      writeStoredWorkflowId(studioStorageKey, undefined);
      setSelectedWorkflowId(boundWorkflowId?.trim() || undefined);
      return;
    }
    setSelectedWorkflowId(readStoredWorkflowId(studioStorageKey));
  }, [boundWorkflowId, currentAgentId, studioStorageKey, draftWorkflowId, onDraftWorkflowChange]);

  const selectedPackagePluginIds = useMemo(() => selectedPluginIds(spec, 'plugin'), [spec]);
  const skillIds = useMemo(() => selectedPluginIds(spec, 'skill'), [spec]);
  const allPluginProjects = useMemo(
    () =>
      plugins
        .filter((item) => Boolean(item.cordisIdentity) && item.selectable !== false)
        .map(pluginResource),
    [plugins]
  );
  const mcpProjects = useMemo(() => mcpTools.map(pluginResource), [mcpTools]);
  const selectedMcpIds = useMemo(() => selectedPluginIds(spec, 'mcp'), [spec]);

  useEffect(() => {
    let active = true;
    setMcpLoading(true);
    setMcpError(false);
    agentLifecycleApi
      .listMcpTools()
      .then((items) => {
        if (active) setMcpTools(items);
      })
      .catch(() => {
        if (active) setMcpError(true);
      })
      .finally(() => {
        if (active) setMcpLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tenantId]);
  const pluginProjects = useMemo(
    () => allPluginProjects.filter((item) => item.plugin?.protocol === 'builtin'),
    [allPluginProjects]
  );
  const skillProjects = useMemo(() => skills.map(skillResource), [skills]);

  const pickerProjects = useMemo(() => {
    const projects =
      picker?.kind === 'plugin'
        ? pluginProtocol === 'mcp'
          ? mcpProjects
          : pluginProjects
        : skillProjects;
    if (!picker || picker.kind === 'plugin')
      return projects.filter((project) => assetSearchText(project).includes(search.toLowerCase()));
    return projects.filter(
      (project) =>
        (picker.source === 'market'
          ? project.catalogSource === 'platform'
          : project.catalogSource !== 'platform') &&
        assetSearchText(project).includes(search.toLowerCase())
    );
  }, [picker, pluginProjects, mcpProjects, skillProjects, pluginProtocol, search]);
  const pickerLoading =
    picker?.kind === 'plugin'
      ? pluginProtocol === 'mcp'
        ? mcpLoading
        : pluginsLoading
      : skillsLoading;
  const selectedInPicker =
    picker?.kind === 'plugin'
      ? pluginProtocol === 'mcp'
        ? selectedMcpIds
        : selectedPackagePluginIds
      : skillIds;
  const pickerSelectionProjects =
    picker?.kind === 'plugin'
      ? pluginProtocol === 'mcp'
        ? mcpProjects
        : pluginProjects
      : skillProjects;
  const workflows = Array.isArray(workflowsQuery.data) ? workflowsQuery.data : [];

  const selectedWorkflow = useMemo(
    () => workflows.find((workflow) => workflow.id === selectedWorkflowId),
    [selectedWorkflowId, workflows]
  );

  function openPicker(kind: PluginSource, source: PickerSource) {
    if (disabled) return;
    setSearch('');
    setPluginProtocol('all');
    onPluginCatalogRequest(kind);
    setPicker({ kind, source });
  }

  async function selectWorkflow(workflowId: string) {
    if (onDraftWorkflowChange) {
      onDraftWorkflowChange(workflowId);
    } else if (!currentAgentId) {
      writeStoredWorkflowId(studioStorageKey, workflowId);
    } else {
      await bindWorkflow.mutateAsync({ agentId: currentAgentId, workflowId });
    }
    setSelectedWorkflowId(workflowId);
  }

  function clearWorkflow() {
    setSelectedWorkflowId(undefined);
    if (onDraftWorkflowChange) {
      onDraftWorkflowChange(undefined);
      return;
    }
    if (!currentAgentId) {
      writeStoredWorkflowId(studioStorageKey, undefined);
      return;
    }
    void unbindWorkflow.mutateAsync({ agentId: currentAgentId }).catch(() => {
      setSelectedWorkflowId(boundWorkflowId?.trim() || undefined);
      void message.error('解除工作流绑定失败');
    });
  }

  function toggleProject(project: PluginCatalogResource) {
    if (!picker) return;
    if (!project.revisionDigest || !project.available) {
      void message.warning('该能力当前不可用');
      return;
    }
    const dependencyId = project.projectId;
    const current = selectedInPicker.map(
      (id) => projectByDependencyId(pickerSelectionProjects, id)?.projectId ?? id
    );
    const next = current.includes(dependencyId)
      ? current.filter((id) => id !== dependencyId)
      : [
          ...current.filter(
            (id) =>
              picker.kind === 'skill' ||
              (id !== project.dependencyId &&
                projectByDependencyId([...pluginProjects, ...mcpProjects], id)?.dependencyId !==
                  project.dependencyId)
          ),
          dependencyId
        ];
    onChange(
      picker.kind === 'skill'
        ? applySkillSelection(spec, next, skillProjects)
        : applyPluginSelection(spec, pluginProtocol === 'mcp' ? 'mcp' : 'plugin', next, [
            ...pluginProjects,
            ...mcpProjects
          ])
    );
  }

  function removeBinding(kind: BindingSource, selectionId: string) {
    if (kind === 'skill') {
      onChange(
        applySkillSelection(
          spec,
          skillIds.filter((id) => id !== selectionId),
          skillProjects
        )
      );
      return;
    }
    onChange(
      applyPluginSelection(
        spec,
        kind,
        (kind === 'mcp' ? selectedMcpIds : selectedPackagePluginIds).filter(
          (id) => id !== selectionId
        ),
        [...pluginProjects, ...mcpProjects]
      )
    );
  }

  /** ✦ AI 建议工具: joining writes ONLY through applyPluginSelection. */
  function joinAiSuggestion(suggestion: AgentAuthoringAssistToolSuggestion) {
    const projects = [...pluginProjects, ...mcpProjects];
    const project = projectByDependencyId(projects, suggestion.id);
    if (!project?.available || !project.revisionDigest) {
      void message.warning('该能力当前不可用');
      return;
    }
    const kind: BindingSource = suggestion.kind === 'mcp' ? 'mcp' : 'plugin';
    const current = (kind === 'mcp' ? selectedMcpIds : selectedPackagePluginIds).map(
      (id) => projectByDependencyId(projects, id)?.projectId ?? id
    );
    if (current.includes(project.projectId)) return;
    onChange(applyPluginSelection(spec, kind, [...current, project.projectId], projects));
  }

  function renderSelected(
    kind: BindingSource,
    projects: PluginCatalogResource[],
    options?: { empty?: boolean; emptyLabel?: string }
  ) {
    if (layout === 'declaration') return null;
    if (kind === 'skill') {
      const dependencies = spec.dependencyRequirements.filter((item) => item.kind === 'skill');
      if (dependencies.length === 0) {
        if (options?.empty === false) return null;
        return (
          <Text type="secondary" className="agent-plugin-empty">
            {options?.emptyLabel ?? interfaceCopy('尚未添加技能')}
          </Text>
        );
      }
      return (
        <Space wrap size={[6, 6]} className="agent-plugin-selected">
          {dependencies.map((dependency) => {
            const project = projectByDependencyId(projects, dependency.id);
            return (
              <Tag
                key={dependency.id}
                color="purple"
                closable={!disabled}
                onClose={() =>
                  onChange(
                    applySkillSelection(
                      spec,
                      skillIds.filter((id) => id !== dependency.id),
                      skillProjects
                    )
                  )
                }
              >
                {pluginDisplayName('skill', dependency.id, project)}
              </Tag>
            );
          })}
        </Space>
      );
    }
    const bindings = spec.pluginBindings.filter((binding) => binding.id.startsWith(`${kind}-`));
    if (bindings.length === 0) {
      if (options?.empty === false) return null;
      return (
        <Text type="secondary" className="agent-plugin-empty">
          {options?.emptyLabel ??
            (kind === 'mcp' ? interfaceCopy('尚未添加 MCP 工具') : interfaceCopy('尚未添加插件'))}
        </Text>
      );
    }
    return (
      <Space wrap size={[6, 6]} className="agent-plugin-selected">
        {bindings.map((binding) => {
          const project = projectByDependencyId(projects, bindingSelectionId(binding));
          return (
            <Tag
              key={binding.id}
              color={kind === 'plugin' ? 'blue' : 'purple'}
              closable={!disabled}
              onClose={() =>
                onChange(
                  applyPluginSelection(
                    spec,
                    kind,
                    (kind === 'mcp' ? selectedMcpIds : selectedPackagePluginIds).filter(
                      (id) => id !== bindingSelectionId(binding)
                    ),
                    [...allPluginProjects, ...mcpProjects]
                  )
                )
              }
            >
              <span>{pluginDisplayName(kind, binding.pluginDependencyId, project)}</span>
            </Tag>
          );
        })}
      </Space>
    );
  }

  function renderPluginActions(kind: PluginSource, size?: 'small') {
    if (kind === 'plugin') {
      return (
        <div className="agent-plugin-actions">
          <Button
            variant="outlined"
            size={size}
            disabled={disabled}
            icon={<Compass size={14} />}
            onClick={() => openPicker(kind, 'owned')}
          >
            {interfaceCopy('选择已安装插件')}
          </Button>
        </div>
      );
    }
    return (
      <div className="agent-plugin-actions">
        <Button
          type="text"
          size={size}
          disabled={disabled}
          icon={<Code2 size={14} />}
          onClick={() => openPicker(kind, 'owned')}
        >
          {interfaceCopy('自建技能')}
        </Button>
        <Button
          type="text"
          size={size}
          disabled={disabled}
          icon={<Compass size={14} />}
          onClick={() => openPicker(kind, 'market')}
        >
          {interfaceCopy('技能市场')}
        </Button>
      </div>
    );
  }

  function renderPluginSource(kind: PluginSource) {
    const projects = kind === 'plugin' ? allPluginProjects : skillProjects;
    const Icon = spectrumIcons[kind];
    const title = kind === 'plugin' ? '插件' : 'Skill 技能';
    const description =
      kind === 'plugin' ? '选择已安装且可用于此智能体的插件' : '选择可复用的技能指令';
    if (layout === 'compact') {
      return (
        <div className="agent-plugin-compact-row" key={kind}>
          <div className="agent-plugin-compact-copy">
            <strong>{title}</strong>
            {renderSelected(kind, projects, { empty: false })}
          </div>
          {renderPluginActions(kind, 'small')}
        </div>
      );
    }
    if (layout === 'tiles') {
      return (
        <article className="agent-plugin-tile" key={kind}>
          <header className="agent-plugin-tile-header">
            <span className="agent-plugin-row-icon" aria-hidden>
              <Icon size={16} />
            </span>
            <div className="agent-plugin-row-copy">
              <strong>{title}</strong>
              <Text type="secondary">{description}</Text>
            </div>
          </header>
          {renderSelected(kind, projects, { empty: !simple })}
          {renderPluginActions(kind)}
        </article>
      );
    }
    return (
      <div className="agent-plugin-row" key={kind}>
        <span className="agent-plugin-row-icon" aria-hidden>
          <Icon size={16} />
        </span>
        <div className="agent-plugin-row-copy">
          <strong>{title}</strong>
          <Text type="secondary">{description}</Text>
          {renderSelected(kind, projects, { empty: !simple })}
        </div>
        {renderPluginActions(kind)}
      </div>
    );
  }

  function versionStrategy(kind: BindingSource, id: string, project?: PluginCatalogResource) {
    const dependency = spec.dependencyRequirements.find(
      (item) =>
        item.kind === (kind === 'skill' ? 'skill' : 'plugin') &&
        item.id === (project?.projectId ?? id)
    );
    return dependency?.revisionDigest ? '固定已安装版本' : '跟随当前安装版本';
  }

  function declarationRows() {
    const pluginRows = selectedPackagePluginIds.map((id) => {
      const project = projectByDependencyId(pluginProjects, id);
      return {
        key: `plugin:${id}`,
        name: pluginDisplayName('plugin', id, project),
        source: `已安装插件 · ${versionStrategy('plugin', id, project)}`,
        scope: project?.operations.length ? project.operations.join('、') : '随应用权限声明',
        configure: () => openPicker('plugin', 'owned'),
        remove: () => removeBinding('plugin', id)
      };
    });
    const skillRows = skillIds.map((id) => {
      const project = projectByDependencyId(skillProjects, id);
      return {
        key: `skill:${id}`,
        name: pluginDisplayName('skill', id, project),
        source: `技能 · ${versionStrategy('skill', id, project)}`,
        scope: project?.operations.length ? project.operations.join('、') : '随应用权限声明',
        configure: () => openPicker('skill', 'owned'),
        remove: () => removeBinding('skill', id)
      };
    });
    const mcpRows = selectedMcpIds.map((id) => {
      const project = projectByDependencyId(mcpProjects, id);
      return {
        key: `mcp:${id}`,
        name: pluginDisplayName('mcp', id, project),
        source: `MCP · ${versionStrategy('mcp', id, project)}`,
        scope: project?.operations.length ? project.operations.join('、') : '随应用权限声明',
        configure: () => openPicker('plugin', 'owned'),
        remove: () => removeBinding('mcp', id)
      };
    });
    const workflow = selectedWorkflowId
      ? [
          {
            key: `workflow:${selectedWorkflowId}`,
            name: (() => {
              const workflow = workflowsQuery.data?.find((item) => item.id === selectedWorkflowId);
              return workflow
                ? assetDisplayView(workflow).name.trim() || '已绑定工作流'
                : '已绑定工作流';
            })(),
            source: '工作流 · 跟随当前安装版本',
            scope: '随工作流定义',
            configure: () => setWorkflowPickerOpen(true),
            remove: clearWorkflow
          }
        ]
      : [];
    return [...pluginRows, ...skillRows, ...mcpRows, ...workflow];
  }

  const configuredCapabilities = layout === 'declaration' ? declarationRows() : [];

  return (
    <section
      className={
        layout === 'tiles'
          ? 'agent-plugin-config is-tiles'
          : layout === 'compact'
            ? 'agent-plugin-config is-compact'
            : 'agent-plugin-config'
      }
      aria-label={interfaceCopy('插件配置')}
    >
      {hideHeader ? null : (
        <header className="agent-plugin-config-header">
          <Text strong>{interfaceCopy('能力绑定')}</Text>
        </header>
      )}

      {layout === 'declaration' ? (
        <div className="agent-console-table" role="table" aria-label={interfaceCopy('已配置能力')}>
          <div className="agent-console-table-head agent-console-capabilities" role="row">
            <span role="columnheader">能力</span>
            <span role="columnheader">来源 / 版本策略</span>
            <span role="columnheader">声明范围</span>
            <span role="columnheader">配置</span>
          </div>
          {configuredCapabilities.length === 0 ? (
            <StatusNotice as="p" tone="neutral" className="agent-console-empty">
              尚未配置能力
            </StatusNotice>
          ) : (
            configuredCapabilities.map((row) => (
              <div
                className="agent-console-table-row agent-console-capabilities"
                role="row"
                key={row.key}
              >
                <span role="cell">{row.name}</span>
                <span role="cell">{row.source}</span>
                <span role="cell">{row.scope}</span>
                <span role="cell" className="agent-console-row-actions">
                  <Button type="text" disabled={disabled} onClick={row.configure}>
                    配置
                  </Button>
                  <Button type="text" disabled={disabled} onClick={row.remove}>
                    移除
                  </Button>
                </span>
              </div>
            ))
          )}
        </div>
      ) : null}

      {sources.map((kind) => renderPluginSource(kind))}

      {sources.includes('plugin') ? (
        <>
          <div className="agent-plugin-row">
            <span className="agent-plugin-row-icon" aria-hidden>
              <SpectrumIcon name="mcp" size={16} />
            </span>
            <div className="agent-plugin-row-copy">
              <strong>{interfaceCopy('MCP 工具')}</strong>
              <Text type="secondary">{interfaceCopy('连接已授权的 MCP 工具服务。')}</Text>
              {renderSelected('mcp', mcpProjects, { empty: false })}
              {mcpError ? (
                <Text type="danger">{interfaceCopy('MCP 工具目录暂时不可用')}</Text>
              ) : null}
            </div>
            <Button
              type="text"
              disabled={disabled}
              onClick={() => {
                openPicker('plugin', 'owned');
                setPluginProtocol('mcp');
              }}
            >
              {interfaceCopy('选择 MCP')}
            </Button>
          </div>
          <ConnectorConfigRow spec={spec} onChange={onChange} disabled={disabled} />
          {aiToolSuggestions?.length ? (
            <div className="agent-plugin-row agent-ai-suggestions">
              <span className="agent-plugin-row-icon" aria-hidden>
                <Sparkles size={16} />
              </span>
              <div className="agent-plugin-row-copy">
                <strong>{interfaceCopy('AI 建议')}</strong>
                <Text type="secondary">
                  {interfaceCopy('AI 根据描述建议的能力，点击「加入」后才写入配置。')}
                </Text>
                <Space wrap size={[6, 6]} className="agent-plugin-selected">
                  {aiToolSuggestions.map((suggestion, index) => {
                    const projects = [...pluginProjects, ...mcpProjects];
                    const project = projectByDependencyId(projects, suggestion.id);
                    const kindPrefix = suggestion.kind === 'mcp' ? 'mcp-' : 'plugin-';
                    const dependencyId = project?.dependencyId ?? suggestion.id;
                    const accepted = spec.pluginBindings.some(
                      (binding) =>
                        binding.pluginDependencyId === dependencyId &&
                        binding.id.startsWith(kindPrefix)
                    );
                    const joinable = Boolean(project?.available && project.revisionDigest);
                    return (
                      <span
                        key={`${suggestion.kind}:${suggestion.id}:${index}`}
                        className={
                          accepted ? 'agent-ai-suggest-chip is-accepted' : 'agent-ai-suggest-chip'
                        }
                      >
                        <span className="agent-ai-suggest-label">{suggestion.label}</span>
                        <span className="agent-ai-suggest-source">{suggestion.sourceBadge}</span>
                        {suggestion.caution ? (
                          <span className="agent-ai-suggest-caution">
                            {interfaceCopy('需注意')}
                          </span>
                        ) : null}
                        {accepted ? (
                          <span className="agent-ai-badge" aria-label="此字段由 AI 生成">
                            AI 生成
                          </span>
                        ) : (
                          <Button
                            type="text"
                            size="small"
                            disabled={disabled || !joinable}
                            onClick={() => joinAiSuggestion(suggestion)}
                          >
                            {joinable ? interfaceCopy('加入') : interfaceCopy('未安装')}
                          </Button>
                        )}
                      </span>
                    );
                  })}
                </Space>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
      {hideWorkflow ? null : (
        <div className="agent-plugin-row">
          <span className="agent-plugin-row-icon" aria-hidden>
            <GitBranch size={16} />
          </span>
          <div className="agent-plugin-row-copy">
            <strong>{interfaceCopy('工作流')}</strong>
            <Text type="secondary">
              {onDraftWorkflowChange
                ? currentAgentId
                  ? interfaceCopy('最多关联 1 个工作流，随保存生效')
                  : interfaceCopy('最多关联 1 个工作流，随本次创建保存')
                : currentAgentId
                  ? interfaceCopy('最多关联 1 个工作流，绑定与解除立即保存')
                  : interfaceCopy('最多关联 1 个工作流，随本次创建保存')}
            </Text>
            {selectedWorkflowId ? (
              <Space wrap size={[6, 6]} className="agent-plugin-selected">
                <Tag closable={!disabled && !workflowMutationPending} onClose={clearWorkflow}>
                  {selectedWorkflow?.name || selectedWorkflowId}
                </Tag>
              </Space>
            ) : null}
          </div>
          <Button
            type="text"
            disabled={disabled || workflowMutationPending}
            icon={<GitBranch size={14} />}
            onClick={() => setWorkflowPickerOpen(true)}
          >
            {selectedWorkflowId ? interfaceCopy('更换工作流') : interfaceCopy('添加工作流')}
          </Button>
        </div>
      )}

      {hideWorkflow ? null : (
        <WorkflowPickerDrawer
          open={workflowPickerOpen}
          tenantId={tenantId}
          currentAgentId={currentAgentId}
          selectedWorkflowId={selectedWorkflowId}
          disabled={disabled || workflowMutationPending}
          workflowEditorHref={workflowEditorHref}
          onClose={() => setWorkflowPickerOpen(false)}
          onSelect={selectWorkflow}
        />
      )}

      <Drawer
        open={Boolean(picker)}
        onClose={() => setPicker(undefined)}
        title={
          picker?.kind === 'plugin'
            ? pluginProtocol === 'mcp'
              ? interfaceCopy('MCP 工具')
              : interfaceCopy('已安装插件')
            : picker?.source === 'market'
              ? interfaceCopy('技能市场')
              : interfaceCopy('自建技能')
        }
        overlaySize="standard"
        destroyOnHidden
      >
        <UnifiedSearchInput
          aria-label={interfaceCopy('搜索可绑定能力')}
          placeholder={interfaceCopy('搜索名称或说明')}
          value={search}
          onChange={(value) => setSearch(value)}
          allowClear
          className="agent-resource-search"
        />
        {pickerProjects.length === 0 ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              pickerLoading
                ? '正在加载…'
                : pluginProtocol === 'mcp' && mcpError
                  ? 'MCP 工具目录暂时不可用，请稍后重试'
                  : search
                    ? '没有匹配的能力'
                    : picker?.kind === 'plugin' && pluginProtocol !== 'mcp'
                      ? '暂无可绑定的插件'
                      : '暂无可用项'
            }
          />
        ) : (
          <ul className="agent-plugin-picker-list">
            {pickerProjects.map((project) => {
              const selected = selectedInPicker.some(
                (id) =>
                  projectByDependencyId(pickerSelectionProjects, id)?.projectId ===
                  project.projectId
              );
              const unavailable = !project.revisionDigest || !project.available;
              // Entry source badge (内置/插件/MCP/技能) via PluginStatus.
              const sourceBadge =
                picker?.kind === 'plugin'
                  ? pluginProtocol === 'mcp'
                    ? 'MCP'
                    : project.plugin?.protocol === 'builtin'
                      ? '内置'
                      : '插件'
                  : '技能';
              return (
                <li key={project.projectId}>
                  <ControlButton
                    htmlType="button"
                    className={selected ? 'is-selected' : undefined}
                    aria-pressed={selected}
                    disabled={disabled || unavailable}
                    onClick={() => toggleProject(project)}
                  >
                    <PluginIdentity
                      plugin={{
                        name: project.name,
                        category:
                          project.plugin?.protocol === 'mcp' ? 'mcp' : (picker?.kind ?? 'plugin')
                      }}
                      summary={project.description || '暂无说明'}
                      badges={
                        <>
                          <PluginStatus>{sourceBadge}</PluginStatus>
                          {selected ? (
                            <PluginStatus tone="selected">{interfaceCopy('已添加')}</PluginStatus>
                          ) : unavailable ? (
                            <PluginStatus tone="warning">{interfaceCopy('暂不可用')}</PluginStatus>
                          ) : null}
                        </>
                      }
                      metadata={
                        project.plugin &&
                        pickerProjects.filter((item) => item.dependencyId === project.dependencyId)
                          .length > 1
                          ? pluginInstallationLabel(
                              project.plugin,
                              pickerProjects.flatMap((item) => (item.plugin ? [item.plugin] : []))
                            )
                          : project.catalogSource === 'platform'
                            ? '平台提供'
                            : undefined
                      }
                    />
                    {selected ? <X size={14} aria-hidden /> : null}
                  </ControlButton>
                  {selected && picker?.kind === 'plugin' && project.operations.length ? (
                    <OperationsNarrower
                      project={project}
                      currentOperations={
                        spec.pluginBindings.find(
                          (binding) => binding.pluginDependencyId === project.dependencyId
                        )?.operations ?? project.operations
                      }
                      disabled={disabled}
                      state={narrowing[project.projectId]}
                      onToggle={(open) =>
                        setNarrowing((current) => ({
                          ...current,
                          [project.projectId]: {
                            open,
                            checked: current[project.projectId]?.checked
                          }
                        }))
                      }
                      onConfirm={(operations) => {
                        onChange(
                          applyBindingOperations(
                            spec,
                            pluginProtocol === 'mcp' ? 'mcp' : 'plugin',
                            project.projectId,
                            operations,
                            [...pluginProjects, ...mcpProjects]
                          )
                        );
                        setNarrowing((current) => ({
                          ...current,
                          [project.projectId]: { open: current[project.projectId]?.open ?? false }
                        }));
                      }}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </Drawer>
    </section>
  );
}

/** Narrowing editor for an already-selected plugin/MCP entry. Narrowing only:
 * operations outside the binding's current set are locked (no widening), and
 * every narrowing commits behind the explicit double confirmation. */
function OperationsNarrower(props: {
  project: PluginCatalogResource;
  currentOperations: string[];
  disabled?: boolean;
  state?: { open: boolean; checked?: string[] };
  onToggle: (open: boolean) => void;
  onConfirm: (operations: string[]) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message, modal } = App.useApp();
  const open = props.state?.open ?? false;
  const effective = props.state?.checked ?? props.currentOperations;
  const narrowed = !props.currentOperations.every((operation) => effective.includes(operation));

  function confirmNarrow(operation: string) {
    const next = effective.filter((item) => item !== operation);
    if (next.length === 0) {
      void message.warning('至少保留一个操作');
      return;
    }
    modal.confirm({
      title: '收窄操作权限',
      content: '已装实例将按收窄后操作执行，收窄立即生效。',
      okText: '确认收窄',
      cancelText: '取消',
      onOk: () => props.onConfirm(next)
    });
  }

  return (
    <div className="agent-plugin-operations">
      <ControlButton
        htmlType="button"
        className="agent-plugin-operations-toggle"
        aria-expanded={open}
        onClick={() => props.onToggle(!open)}
      >
        {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        {interfaceCopy('操作权限')}（{effective.length}/{props.project.operations.length}）
        {narrowed ? (
          <span className="agent-ai-suggest-caution">{interfaceCopy('已收窄')}</span>
        ) : null}
      </ControlButton>
      {open ? (
        <div
          className="agent-plugin-operations-list"
          role="group"
          aria-label={interfaceCopy('操作权限')}
        >
          {props.project.operations.map((operation) => {
            const locked = !props.currentOperations.includes(operation);
            return (
              <Checkbox
                key={operation}
                checked={effective.includes(operation)}
                disabled={props.disabled || locked}
                onChange={(event) => {
                  if (event.target.checked) return;
                  confirmNarrow(operation);
                }}
              >
                {operation}
              </Checkbox>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

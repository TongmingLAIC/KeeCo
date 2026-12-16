import { spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { WorkflowNativeNodeKind } from '@keeco/plugins/agents/client/lifecycle';
import type { WorkflowSecurityMaterial } from '@keeco/shared/api/types/agentLifecycle';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { Button, IconButton, ListItemButton, Select, Switch } from '@keeco/components/basic';
import { WorkflowNodeOption } from './WorkflowNodeOption';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  BookOpen,
  Bot,
  Braces,
  CalendarClock,
  CircleHelp,
  CirclePlay,
  CircleStop,
  Clock3,
  Code2,
  Combine,
  Database,
  DatabaseBackup,
  FileText,
  GitBranch,
  GitFork,
  Layers,
  LayoutGrid,
  Mail,
  Merge,
  MessageSquare,
  MessageSquareReply,
  MessageSquareText,
  OctagonPause,
  PackageCheck,
  RadioTower,
  Repeat2,
  Route,
  Save,
  Search,
  Shield,
  ShieldCheck,
  SkipForward,
  Sparkles,
  Table2,
  Type,
  Undo2,
  UserCheck,
  Webhook,
  Workflow,
  Wrench,
  X
} from 'lucide-react';
import { useId, useMemo, useRef, useState, type ComponentType, type KeyboardEvent } from 'react';
import {
  WORKFLOW_FORM_MATERIALS_BY_NODE_KIND,
  type WorkflowFormMaterial
} from '../canvas/workflowFormMaterials';
import { UCP_DAP_AUTHORIZATION_MATERIAL_KEY } from '../model/ucpDapAuthorizationRecipe';
import {
  WORKFLOW_ADVANCED_AUTHORING_NODE_KINDS,
  WORKFLOW_AUTHORABLE_NODE_KIND_SET,
  WORKFLOW_RECOMMENDED_NODE_KIND_SET
} from '../model/workflowAuthoringRules';
import {
  WORKFLOW_NODE_CATALOG_DEFINITIONS,
  WORKFLOW_NODE_CATALOG_GROUP_ORDER,
  WORKFLOW_NODE_SEARCH_ALIASES,
  workflowNodeKindLabel,
  type WorkflowNodeCatalogDefinition
} from '../model/workflowNodeCatalog';
import type { WorkflowCatalogInsertionContext } from '../model/workflowPorts';

export type WorkflowCatalogMaterialKey =
  WorkflowNativeNodeKind | typeof UCP_DAP_AUTHORIZATION_MATERIAL_KEY;

interface NodeMaterial {
  key: WorkflowCatalogMaterialKey;
  /** Native canvas card used while dragging a recipe material. */
  kind: WorkflowNativeNodeKind;
  title: string;
  description: string;
  group: WorkflowNodeCatalogDefinition['group'];
  icon: ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean }>;
  searchAliases: readonly string[];
  recipe?: 'ucp-dap-authorization';
  disabledReason?: string;
  /**
   * Official editor materials used by the node's semantic form. An empty
   * array means the node only needs the canvas form engine plus the product's
   * standard controls.
   */
  formMaterials?: readonly WorkflowFormMaterial[];
}

export type { NodeMaterial };

const NODE_MATERIAL_ICONS: Record<WorkflowNativeNodeKind, NodeMaterial['icon']> = {
  Start: CirclePlay,
  Input: ArrowDownToLine,
  Output: ArrowUpFromLine,
  End: CircleStop,
  Prompt: MessageSquareText,
  ModelCall: Sparkles,
  Transform: Code2,
  Text: Type,
  Json: Braces,
  AgentCall: Bot,
  SubWorkflow: Workflow,
  IntentDetector: Search,
  Condition: GitBranch,
  Router: Route,
  Loop: Repeat2,
  ToolLoop: Wrench,
  VariableAggregator: Combine,
  Break: OctagonPause,
  Continue: SkipForward,
  Parallel: GitFork,
  Join: Merge,
  Batch: Layers,
  Wait: Clock3,
  Schedule: CalendarClock,
  EventReceive: RadioTower,
  HumanApproval: UserCheck,
  Question: CircleHelp,
  PluginCall: spectrumIcons.plugin,
  WebhookCall: Webhook,
  SendEmail: Mail,
  SendMessage: MessageSquare,
  DocumentOperation: FileText,
  SpreadsheetOperation: Table2,
  KnowledgeRetrieve: BookOpen,
  ArtifactExecution: PackageCheck,
  Checkpoint: Save,
  Compensate: Undo2,
  MemoryRead: DatabaseBackup,
  MemoryWrite: Database,
  MessageReply: MessageSquareReply,
  AuthorizationProbe: Shield
};

const NATIVE_NODE_MATERIAL_DEFINITIONS: readonly Omit<NodeMaterial, 'formMaterials'>[] =
  WORKFLOW_NODE_CATALOG_DEFINITIONS.map((definition) => ({
    ...definition,
    key: definition.kind,
    searchAliases: WORKFLOW_NODE_SEARCH_ALIASES[definition.kind],
    icon: NODE_MATERIAL_ICONS[definition.kind]
  }));

const SECURITY_RECIPE_MATERIAL: NodeMaterial = {
  key: UCP_DAP_AUTHORIZATION_MATERIAL_KEY,
  kind: 'PluginCall',
  title: '授权 SDK',
  description: '请求记忆访问权限，确认后读取获准内容',
  group: '安全',
  icon: ShieldCheck,
  searchAliases: ['ucp', 'dap', '授权', '安全', '隐私', 'grant'],
  recipe: 'ucp-dap-authorization'
};

const NATIVE_NODE_MATERIALS: readonly NodeMaterial[] = NATIVE_NODE_MATERIAL_DEFINITIONS.map(
  (material) => ({
    ...material,
    formMaterials: WORKFLOW_FORM_MATERIALS_BY_NODE_KIND[material.kind]
  })
);
export const nativeNodeMaterials = NATIVE_NODE_MATERIALS;
export const canvasCatalogMaterials = [
  ...NATIVE_NODE_MATERIALS.filter(({ kind }) => WORKFLOW_AUTHORABLE_NODE_KIND_SET.has(kind)),
  SECURITY_RECIPE_MATERIAL
];
export const recommendedCanvasCatalogMaterials = canvasCatalogMaterials.filter(({ kind }) =>
  WORKFLOW_RECOMMENDED_NODE_KIND_SET.has(kind)
);
export const advancedCanvasCatalogMaterials = canvasCatalogMaterials.filter(({ kind }) =>
  WORKFLOW_ADVANCED_AUTHORING_NODE_KINDS.has(kind)
);
export const nodeCatalogKinds = NATIVE_NODE_MATERIALS.map(({ kind }) => kind);
export const canvasCatalogKinds = canvasCatalogMaterials
  .filter(({ recipe }) => !recipe)
  .map(({ kind }) => kind);

export function selectCanvasCatalogMaterials(
  keyword = '',
  includeAdvanced = false,
  securityMaterial?: WorkflowSecurityMaterial
) {
  const normalizedKeyword = keyword.trim().toLocaleLowerCase('zh-CN');
  const source =
    includeAdvanced || normalizedKeyword
      ? canvasCatalogMaterials
      : recommendedCanvasCatalogMaterials;
  const availabilityAware = securityMaterial
    ? source.map((material) =>
        material.recipe === 'ucp-dap-authorization'
          ? {
              ...material,
              disabledReason:
                securityMaterial?.available === true
                  ? undefined
                  : (securityMaterial.unavailableReason ?? interfaceCopy('正在检查授权服务…'))
            }
          : material
      )
    : source;
  if (!normalizedKeyword) return availabilityAware;
  return availabilityAware.filter(({ title, description, key, group, searchAliases }) =>
    [
      title,
      description,
      key,
      group,
      interfaceCopy(title === '开始' ? '工作流开始节点' : title),
      interfaceCopy(description),
      interfaceCopy(group),
      ...searchAliases
    ]
      .join(' ')
      .toLocaleLowerCase('zh-CN')
      .includes(normalizedKeyword)
  );
}

const commonNodes: readonly WorkflowCatalogMaterialKey[] = [
  'ModelCall',
  'Condition',
  'Text',
  'End'
];

export function NodeCatalog({
  enterpriseWorkflowName,
  onAdd,
  onClose,
  securityMaterial
}: {
  enterpriseWorkflowName?: string;
  onAdd: (key: WorkflowCatalogMaterialKey) => void;
  onClose?: () => void;
  insertionContext?: WorkflowCatalogInsertionContext;
  securityMaterial?: WorkflowSecurityMaterial;
}) {
  const language = useInterfaceLanguage();
  const [keyword, setKeyword] = useState('');
  const enterprise = enterpriseWorkflowName !== undefined;
  const [selected, setSelected] = useState<WorkflowCatalogMaterialKey>();
  const [showAll, setShowAll] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [category, setCategory] = useState<NodeMaterial['group'] | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const advancedId = useId();
  const searching = Boolean(keyword.trim());
  const materials = useMemo(
    () => selectCanvasCatalogMaterials(keyword, enterprise || showAdvanced, securityMaterial),
    [keyword, enterprise, securityMaterial, showAdvanced, language]
  );
  const groups = WORKFLOW_NODE_CATALOG_GROUP_ORDER.filter((group) =>
    materials.some((material) => material.group === group)
  );
  const currentCategory = searching || !category || !groups.includes(category) ? null : category;
  const shownGroups = currentCategory ? [currentCategory] : groups;
  const count = currentCategory
    ? materials.filter((material) => material.group === currentCategory).length
    : materials.length;

  function selectCategory(next: typeof category) {
    setCategory(next);
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
  }

  function moveWithinResults(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)
    )
      return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('.workflow-node-option:enabled')
    );
    const index = items.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    if (event.key === 'ArrowUp' && index === 0) {
      searchRef.current?.focus();
      return;
    }
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : index + (event.key === 'ArrowDown' ? 1 : -1);
    items[Math.min(next, items.length - 1)]?.focus();
  }

  const searchInput = (
    <UnifiedSearchInput
      inputRef={searchRef}
      autoFocus={Boolean(onClose)}
      presentation={enterprise ? 'default' : 'navigation'}
      showLeadingIcon={!enterprise}
      value={keyword}
      placeholder={enterprise ? interfaceCopy('输入节点名') : interfaceCopy('搜索节点')}
      aria-label={interfaceCopy('搜索节点')}
      onChange={(value) => {
        setKeyword(value);
        if (enterprise) setSelected(undefined);
        if (resultsRef.current) resultsRef.current.scrollTop = 0;
      }}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' || event.nativeEvent.isComposing) return;
        const first = resultsRef.current?.querySelector<HTMLButtonElement>(
          '.workflow-node-option:enabled'
        );
        if (first) {
          event.preventDefault();
          first.focus();
        }
      }}
    />
  );

  if (enterprise && onClose) {
    const filtered = category
      ? materials.filter((material) => material.group === category)
      : materials;
    const shortlist = !showAll && !category && !searching;
    const options = shortlist
      ? commonNodes.flatMap((key) => filtered.filter((material) => material.key === key))
      : filtered;
    const choice = options.find((option) => option.key === selected && !option.disabledReason);
    return (
      <section className="workflow-node-picker" aria-label={interfaceCopy('添加节点')}>
        <header className="workflow-node-picker-heading">
          <Workflow size={20} aria-hidden />
          <h2>{interfaceCopy('添加节点')}</h2>
          <IconButton
            label={interfaceCopy('关闭')}
            icon={<X size={16} aria-hidden />}
            onClick={onClose}
          />
        </header>
        <div className="workflow-enterprise-picker-body">
          <p>
            {enterpriseWorkflowName} · {interfaceCopy('独立添加，不自动连线')}
          </p>
          <div className="workflow-enterprise-picker-row">
            <span>{interfaceCopy('搜索节点')}</span>
            {searchInput}
          </div>
          <div className="workflow-enterprise-picker-row">
            <span>{interfaceCopy('分类')}</span>
            <Select
              aria-label={interfaceCopy('分类')}
              getPopupContainer={(trigger) => trigger.parentElement!}
              value={category ?? 'all'}
              options={[
                { value: 'all', label: interfaceCopy('全部节点') },
                ...WORKFLOW_NODE_CATALOG_GROUP_ORDER.map((group) => ({
                  value: group,
                  label: interfaceCopy(group)
                }))
              ]}
              onChange={(value: NodeMaterial['group'] | 'all') => {
                selectCategory(value === 'all' ? null : value);
                setSelected(undefined);
                setShowAll(true);
              }}
            />
          </div>
          <div
            ref={resultsRef}
            className="workflow-enterprise-picker-results"
            onKeyDown={moveWithinResults}
          >
            {options.map((material) => (
              <ListItemButton
                key={material.key}
                className="workflow-node-option workflow-enterprise-picker-row"
                variant="row"
                aria-pressed={choice?.key === material.key}
                disabled={Boolean(material.disabledReason)}
                onClick={() => setSelected(material.key)}
              >
                <span>{interfaceCopy(material.title)}</span>
                <strong>{material.disabledReason ?? interfaceCopy(material.description)}</strong>
              </ListItemButton>
            ))}
            {!options.length && <p role="status">{interfaceCopy('没有匹配的节点')}</p>}
            {shortlist && filtered.length > options.length && (
              <Button
                type="link"
                onClick={() => {
                  setShowAll(true);
                  searchRef.current?.focus();
                }}
              >
                {interfaceCopy('查看全部 {{v0}} 个节点', { v0: filtered.length })}
              </Button>
            )}
          </div>
        </div>
        <footer className="workflow-enterprise-settings-actions">
          <Button onClick={onClose}>{interfaceCopy('取消')}</Button>
          <Button type="primary" disabled={!choice} onClick={() => choice && onAdd(choice.key)}>
            {interfaceCopy('插入节点')}
          </Button>
        </footer>
      </section>
    );
  }
  return (
    <section className="workflow-node-picker" aria-label={interfaceCopy('节点组件')}>
      {onClose && (
        <header className="workflow-node-picker-heading">
          <LayoutGrid size={17} aria-hidden />
          <h2>{interfaceCopy('节点组件')}</h2>
          <IconButton
            size="small"
            label={interfaceCopy('关闭')}
            icon={<X size={16} aria-hidden />}
            onClick={onClose}
          />
        </header>
      )}
      <div className="workflow-node-picker-search">{searchInput}</div>
      <div className="workflow-node-picker-body">
        {!searching && (
          <div
            className="workflow-node-picker-categories"
            role="group"
            aria-label={interfaceCopy('节点分类')}
          >
            {[null, ...groups].map((group) => (
              <Button
                key={group ?? 'all'}
                size="small"
                color={currentCategory === group ? 'primary' : 'default'}
                variant={currentCategory === group ? 'filled' : 'text'}
                aria-pressed={currentCategory === group}
                onClick={() => selectCategory(group)}
              >
                {group ? interfaceCopy(group) : interfaceCopy('全部')}
              </Button>
            ))}
          </div>
        )}
        <div
          ref={resultsRef}
          className="workflow-node-picker-results"
          onKeyDown={moveWithinResults}
        >
          {shownGroups.map((group) => (
            <section key={group} className="workflow-node-picker-family">
              <h3>{interfaceCopy(group)}</h3>
              {materials
                .filter((material) => material.group === group)
                .map((material) => (
                  <WorkflowNodeOption key={material.key} material={material} onAdd={onAdd} />
                ))}
            </section>
          ))}
          {!count && (
            <div className="workflow-node-picker-empty">
              <Search size={23} aria-hidden />
              <p>{interfaceCopy('没有匹配的节点')}</p>
              <Button
                type="link"
                size="small"
                onClick={() => {
                  setKeyword('');
                  searchRef.current?.focus();
                }}
              >
                {interfaceCopy('清除搜索')}
              </Button>
            </div>
          )}
        </div>
      </div>
      <footer className="workflow-node-picker-footer">
        {!searching && (
          <div className="workflow-node-picker-scope">
            <Switch
              size="small"
              id={advancedId}
              checked={showAdvanced}
              onChange={setShowAdvanced}
              aria-label={interfaceCopy('显示高级节点')}
            />
            <label htmlFor={advancedId}>{interfaceCopy('高级节点')}</label>
          </div>
        )}
        <span role="status">{interfaceCopy('{{v0}} 个节点', { v0: count })}</span>
      </footer>
    </section>
  );
}

export function nodeTitle(kind: WorkflowNativeNodeKind) {
  return workflowNodeKindLabel(kind);
}

import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ModelLabel } from '@keeco/components/basic/ModelLabel';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  LocalizedTextInput,
  TranslationFields
} from '@keeco/components/advanced/LocalizedTextInput';
import { AssetLocalizationFields } from '@keeco/components/advanced/AssetLocalizationFields';
import {
  localizedAsset,
  localizedAssetField,
  assetLocalization,
  normalizeAssetI18n,
  type AssetLocalization
} from '@keeco/contracts';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { SaveButton } from '@keeco/components/basic/Controls';
import {
  App,
  Button,
  Form,
  Input,
  ListItemButton,
  Popover,
  Select,
  Upload
} from '@keeco/components/basic';
import { InlineTabs } from '@keeco/components/basic/InlineTabs';
import { AssetTranslationField } from '@keeco/components/advanced/LocalizedTextInput';
import {
  ArrowLeft,
  Bot,
  ChevronDown,
  ChevronRight,
  History,
  ImagePlus,
  Maximize2,
  MessageSquare,
  Minimize2,
  Plus,
  Puzzle,
  Rocket,
  Save,
  SlidersHorizontal
} from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AgentSpec } from '@keeco/contracts/graph-definition';
import type { AuthorizedModelAuthoringView, TenantSkillView } from '@keeco/shared/api';
import type { AgentPluginView } from '@keeco/shared/api/types/agentLifecycle';
import { DEFAULT_AGENT_AVATARS } from '@keeco/components/advanced';
import {
  applySystemPromptToGraph,
  isUnresolvedStudioModelDependency,
  readModelDependencyId
} from '../model/conversationalTemplate';
import type { AiAssistFieldId } from '../model/aiAssistFill';
import type { AgentAuthoringAssistToolSuggestion } from '@keeco/contracts';
import { PluginConfigSection } from './PluginConfigSection';
import { RuntimeConfigSection } from './RuntimeConfigSection';

const { TextArea } = Input;
const consoleSections = [
  { key: 'appearance', label: '对话外观', description: '欢迎语与推荐问题', Icon: MessageSquare },
  { key: 'permissions', label: '能力与权限', description: '插件、技能与工作流', Icon: Puzzle },
  { key: 'runtime', label: '运行配置', description: '沙箱与发现', Icon: SlidersHorizontal },
  { key: 'versions', label: '版本与发布', description: '发布记录与使用范围', Icon: History }
];

/** Conversation copy locales; one at a time is edited through the appearance pane. */
const appearanceLanguages = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en', label: 'English' }
] as const;

function appearanceLanguageLabel(locale: string): string {
  return appearanceLanguages.find((language) => language.value === locale)?.label ?? locale;
}

const AI_EDIT_KEYS: Record<string, AiAssistFieldId> = {
  name: 'name',
  description: 'description',
  systemPrompt: 'systemPrompt',
  greeting: 'greeting',
  suggestedQuestions: 'suggestedQuestions'
};

/** Form change keys → provenance fields whose AI badge a manual edit removes. */
function aiEditedFields(changed: Record<string, unknown>): AiAssistFieldId[] {
  const fields: AiAssistFieldId[] = [];
  for (const [key, value] of Object.entries(changed)) {
    const mapped = AI_EDIT_KEYS[key];
    if (mapped) {
      fields.push(mapped);
    } else if (key === 'conversationI18n') {
      // Translations carry per-locale copies of the conversation fields.
      const text = JSON.stringify(value ?? {});
      if (text.includes('greeting')) fields.push('greeting');
      if (text.includes('suggestedQuestions')) fields.push('suggestedQuestions');
    }
  }
  return fields;
}

export interface ConversationalConfigPanelProps {
  spec: AgentSpec;
  agentName: string;
  syncKey: string;
  tenantId: string;
  currentAgentId?: string;
  boundWorkflowId?: string;
  draftWorkflowId?: string;
  onDraftWorkflowChange?: (workflowId?: string) => void;
  models: AuthorizedModelAuthoringView[];
  modelsLoading?: boolean;
  modelsFailed?: boolean;
  fixedModelCatalogIds?: Record<string, string>;
  plugins: AgentPluginView[];
  skills: TenantSkillView[];
  pluginsLoading?: boolean;
  skillsLoading?: boolean;
  avatarUrl: string;
  disabled?: boolean;
  dirty?: boolean;
  saveLoading?: boolean;
  saveDisabled?: boolean;
  publishLoading?: boolean;
  /** Gate the secondary action (e.g. runtime package must validate before apply). */
  publishDisabled?: boolean;
  workflowEditorHref: (workflowId?: string) => string;
  headerExtra?: ReactNode;
  /**
   * Model dependency currently bound by the spec. Conversational specs resolve it
   * from the graph; the sandbox ArtifactExecution path reads a different node, so
   * the owning page supplies it.
   */
  modelDependencyId?: string;
  /** Used for local IM channel / workflow draft persistence until backend lands. */
  studioStorageKey?: string;
  onPluginCatalogRequest: (kind: 'plugin' | 'skill') => void;
  /**
   * T1 avatar identity: the picker/upload hands the owning page both a
   * display URL and the server-side persistence reference (`null` when the
   * choice is preview-only — legacy fallback before any save). The page
   * folds the ref into the unified save transaction.
   */
  onAvatarChange: (avatar: { url: string; ref: string | null }) => void;
  /**
   * Persists upload bytes to the agent attachment plane and returns the
   * `attachment:<id>` reference. Absent hosts degrade to a local preview
   * with no persistence (ref null).
   */
  onAvatarUpload?: (file: File) => Promise<string | null>;
  onChange: (spec: AgentSpec) => void;
  onModelChange: (modelCatalogId?: string) => Promise<void> | void;
  onSave: () => void;
  /** Strong publish path (model / AgentSpec gates); always shown next to 保存. */
  onPublish: () => void;
  /** Hide workflow bind controls (sandbox-package Workspace). */
  hideWorkflow?: boolean;
  /** Hide system prompt editor (sandbox-package Workspace). */
  hideSystemPrompt?: boolean;
  /** Hide conversational model picker (sandbox ArtifactExecution path). */
  hideModel?: boolean;
  /** Hide plugin/skill/workflow plugin section. */
  hidePlugins?: boolean;
  /** Force sandbox on and disable the switch. */
  sandboxLocked?: boolean;
  /** Label for the secondary action button (default 发布). */
  publishLabel?: string;
  /** Extra rows rendered inside runtime config (e.g. sandbox workspace entry service). */
  runtimeRows?: ReactNode;
  /** Extra section rendered before runtime config (e.g. tenant-editable settings). */
  beforeRuntime?: ReactNode;
  /** Extra section rendered after runtime config (e.g. read-only package materials). */
  afterRuntime?: ReactNode;
  /** Admin console separates the draft being edited from the published release. */
  presentation?: 'studio' | 'console';
  saveLabel?: string;
  statusLine?: string;
  onBack?: () => void;
  /** Where the back arrow leads. The studio names it in its own back row. */
  backLabel?: string;
  debugActive?: boolean;
  onToggleDebug?: () => void;
  optimize?: ReactNode;
  sideCard?: ReactNode | ((openVersions: () => void) => ReactNode);
  releasePanel?: ReactNode;
  /** ✦ AI 自动创建 provenance: field → its value was AI-generated (badge). */
  aiFieldProvenance?: Readonly<Partial<Record<AiAssistFieldId, boolean>>>;
  /** Manual edit removes the badge; caller owns the provenance state. */
  onAiFieldEdit?: (fields: readonly AiAssistFieldId[]) => void;
  /** ✦ AI 建议工具 chips (plugin/MCP); rendered by PluginConfigSection, never written directly. */
  aiToolSuggestions?: readonly AgentAuthoringAssistToolSuggestion[];
}

interface ConfigFormValues extends Omit<AssetLocalization, 'name' | 'description'> {
  conversationI18n?: import('@keeco/contracts').AssetI18n | undefined;
  greeting?: string;
  suggestedQuestions?: string[];
  name: string;
  description: string;
  systemPrompt: string;
  modelCatalogId?: string;
  sandbox: boolean;
  a2a: boolean;
  publicCard: boolean;
}

function valuesFromSpec(
  spec: AgentSpec,
  agentName: string,
  models: AuthorizedModelAuthoringView[],
  boundModelDependencyId?: string
) {
  const modelDependencyId = boundModelDependencyId ?? readModelDependencyId(spec);
  const selectedModel = isUnresolvedStudioModelDependency(modelDependencyId)
    ? undefined
    : (models.find(({ modelCatalogId }) => modelCatalogId?.toLowerCase() === modelDependencyId) ??
      models.find(({ modelCatalogId }) => modelCatalogId === modelDependencyId));
  return {
    ...assetLocalization({
      ...spec.metadata,
      name: spec.metadata.name || agentName,
      description: spec.metadata.description ?? ''
    }),
    conversationI18n: spec.conversation?.i18n,
    greeting: spec.conversation?.greeting,
    suggestedQuestions: spec.conversation?.suggestedQuestions ?? [],
    systemPrompt: spec.instructions.system,
    modelCatalogId: selectedModel?.modelCatalogId,
    a2a: spec.protocolPolicy?.a2a === true,
    publicCard: spec.protocolPolicy?.publicCard === true,
    sandbox: Boolean(spec.executionRequirements.sandbox)
  } satisfies ConfigFormValues;
}

export function ConversationalConfigPanel({
  spec,
  agentName,
  syncKey,
  tenantId,
  currentAgentId,
  boundWorkflowId,
  draftWorkflowId,
  onDraftWorkflowChange,
  models,
  modelsLoading,
  modelsFailed,
  fixedModelCatalogIds,
  plugins,
  skills,
  pluginsLoading,
  skillsLoading,
  avatarUrl,
  disabled,
  dirty,
  saveLoading,
  saveDisabled,
  publishLoading,
  publishDisabled = false,
  workflowEditorHref,
  headerExtra,
  modelDependencyId: suppliedModelId,
  studioStorageKey = 'create-draft',
  onPluginCatalogRequest,
  onAvatarChange,
  onAvatarUpload,
  onChange,
  onModelChange,
  onSave,
  onPublish,
  hideWorkflow = false,
  hideSystemPrompt = false,
  hideModel = false,
  hidePlugins = false,
  sandboxLocked = false,
  publishLabel = '发布',
  runtimeRows,
  beforeRuntime,
  afterRuntime,
  presentation = 'studio',
  saveLabel,
  statusLine,
  onBack,
  backLabel,
  debugActive = false,
  onToggleDebug,
  optimize,
  sideCard,
  releasePanel,
  aiFieldProvenance,
  onAiFieldEdit,
  aiToolSuggestions
}: ConversationalConfigPanelProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message } = App.useApp();
  const dependencyId = suppliedModelId ?? readModelDependencyId(spec);
  const modelDependencyId = dependencyId && (fixedModelCatalogIds?.[dependencyId] ?? dependencyId);
  const modelExpired =
    !modelsLoading &&
    !modelsFailed &&
    !isUnresolvedStudioModelDependency(modelDependencyId) &&
    !models.some(
      (m) =>
        m.modelCatalogId === modelDependencyId ||
        m.modelCatalogId?.toLowerCase() === modelDependencyId
    );
  const [form] = Form.useForm<ConfigFormValues>();
  const [modelChanging, setModelChanging] = useState(false);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [consoleTab, setConsoleTab] = useState('config');
  const [showDescription, setShowDescription] = useState(false);
  const [largePrompt, setLargePrompt] = useState(false);
  const configRef = useRef<HTMLDivElement>(null);
  const previousTab = useRef(consoleTab);
  useEffect(() => {
    const previous = previousTab.current;
    if (previous === consoleTab) return;
    previousTab.current = consoleTab;
    const target =
      consoleTab === 'config'
        ? '[data-config-section="' + previous + '"]'
        : '[role="tab"][aria-selected="true"]';
    const scroll = configRef.current?.querySelector('.agent-conversation-scroll');
    if (scroll) scroll.scrollTop = 0;
    configRef.current?.querySelector<HTMLElement>(target)?.focus();
  }, [consoleTab]);
  const [editLocale, setEditLocale] = useState<string>('zh-CN');
  const conversationI18nValue = Form.useWatch('conversationI18n', form) as
    import('@keeco/contracts').AssetI18n | undefined;
  const greetingValue = Form.useWatch('greeting', form) as string | undefined;
  const suggestedQuestionsValue = Form.useWatch('suggestedQuestions', form) as string[] | undefined;
  /** Locale owning the standard conversation fields; other locales are translations. */
  const fallbackLocale = conversationI18nValue?.defaultLocale ?? 'zh-CN';
  const consoleMode = presentation === 'console';
  const hidePane = (pane: string) => consoleMode && consoleTab !== pane;
  const configHome = consoleMode && consoleTab === 'config';
  const capabilities =
    spec.pluginBindings.length +
    spec.dependencyRequirements.filter(({ kind }) => kind === 'skill').length +
    (draftWorkflowId ? 1 : 0);
  const saveText = saveLabel ?? (consoleMode ? '保存草稿' : interfaceCopy('保存'));

  /** AI-generated provenance badge shown to the right of a field label. */
  const aiBadge = (field: AiAssistFieldId) =>
    aiFieldProvenance?.[field] ? (
      <span className="agent-ai-badge" aria-label="此字段由 AI 生成">
        AI 生成
      </span>
    ) : null;
  const labelWithBadge = (label: string, field: AiAssistFieldId): ReactNode => (
    <span className="agent-field-label">
      {interfaceCopy(label)}
      {aiBadge(field)}
    </span>
  );
  const identityAiBadge =
    aiFieldProvenance?.name || aiFieldProvenance?.description ? aiBadge('name') : null;

  const previousSyncKey = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousSyncKey.current === syncKey) return;
    previousSyncKey.current = syncKey;
    form.setFieldsValue(valuesFromSpec(spec, agentName, models, modelDependencyId));
  }, [syncKey, spec, agentName, models, modelDependencyId, form]);

  useEffect(() => {
    const resolved = valuesFromSpec(spec, agentName, models, modelDependencyId);
    const current = form.getFieldValue('modelCatalogId') as string | undefined;
    // Keep model changes made from the debug panel and late-loaded catalog
    // options synchronized with this form without inventing a default.
    const patch: Partial<ConfigFormValues> = {};
    if (resolved.modelCatalogId !== current) {
      patch.modelCatalogId = resolved.modelCatalogId;
    }
    if (sandboxLocked && form.getFieldValue('sandbox') !== true) {
      patch.sandbox = true;
    }
    if (Object.keys(patch).length > 0) {
      form.setFieldsValue(patch);
    }
  }, [agentName, form, modelDependencyId, models, sandboxLocked, spec]);

  function commit() {
    const values = {
      ...valuesFromSpec(spec, agentName, models, modelDependencyId),
      ...form.getFieldsValue(true),
      ...(sandboxLocked ? { sandbox: true } : {})
    };
    const sandbox = sandboxLocked ? true : values.sandbox;
    const systemPrompt = hideSystemPrompt ? spec.instructions.system : values.systemPrompt;
    let next: AgentSpec = {
      ...spec,
      metadata: {
        ...spec.metadata,
        ...assetLocalization(values),
        name: assetLocalization(values).name ?? spec.metadata.name,
        description: assetLocalization(values).description ?? spec.metadata.description,
        key: spec.metadata.key
      },
      conversation: {
        ...spec.conversation,
        ...(values.conversationI18n ? { i18n: normalizeAssetI18n(values.conversationI18n) } : {}),
        greeting: values.greeting,
        suggestedQuestions: values.suggestedQuestions
      },
      instructions: {
        system: systemPrompt,
        guardrails: spec.instructions.guardrails
      },
      executionRequirements: {
        ...spec.executionRequirements,
        sandbox
      },
      protocolPolicy: {
        a2a: values.a2a,
        ...(values.a2a && values.publicCard ? { publicCard: true } : {})
      },
      experience: {
        ...spec.experience,
        surfaces: spec.experience.surfaces.map((surface) =>
          surface.kind === 'chat' || surface.kind === 'workspace'
            ? { ...surface, title: localizedAsset(values, 'zh-CN').name.trim() || surface.title }
            : surface
        )
      }
    };

    if (!hideSystemPrompt) {
      next = applySystemPromptToGraph(next, systemPrompt);
    }

    onChange(next);
  }

  async function changeModel(modelCatalogId?: string) {
    const previous = valuesFromSpec(spec, agentName, models, modelDependencyId).modelCatalogId;
    setModelChanging(true);
    try {
      await onModelChange(modelCatalogId);
      // A user-driven model change is manual, even when AI picked the last pin.
      onAiFieldEdit?.(['model']);
    } catch {
      form.setFieldValue('modelCatalogId', previous);
    } finally {
      setModelChanging(false);
    }
  }

  /** Removing a question renumbers the per-locale translation keys behind it. */
  function removeSuggestedQuestion(remove: (index: number) => void, index: number) {
    const current = form.getFieldValue('conversationI18n') as
      import('@keeco/contracts').AssetI18n | undefined;
    if (current) {
      const translations = Object.fromEntries(
        Object.entries(current.translations).map(([locale, messages]) => [
          locale,
          Object.fromEntries(
            Object.entries(messages).flatMap(([key, text]) => {
              const match = /^suggestedQuestions\.(\d+)$/.exec(key);
              if (!match) return [[key, text]];
              const order = Number(match[1]);
              return order === index
                ? []
                : [[`suggestedQuestions.${order > index ? order - 1 : order}`, text]];
            })
          )
        ])
      );
      form.setFieldValue('conversationI18n', { ...current, translations });
    }
    remove(index);
  }

  const previewName = localizedAsset(spec.metadata, editLocale).name || agentName;
  const previewGreeting = localizedAssetField(
    { greeting: greetingValue, i18n: conversationI18nValue },
    'greeting',
    editLocale
  );
  const previewQuestions = (suggestedQuestionsValue ?? [])
    .map((text, index) =>
      localizedAssetField(
        { [`suggestedQuestions.${index}`]: text, i18n: conversationI18nValue },
        `suggestedQuestions.${index}`,
        editLocale
      )
    )
    .map((text) => text.trim())
    .filter(Boolean);

  const avatarLibrary = (
    <div
      className="agent-studio-avatar-library"
      role="listbox"
      aria-label={interfaceCopy('选择头像')}
    >
      {DEFAULT_AGENT_AVATARS.map((avatar) => (
        <ControlButton
          key={avatar.id}
          htmlType="button"
          role="option"
          aria-selected={avatarUrl === avatar.src}
          aria-label={avatar.label}
          title={avatar.label}
          className={avatarUrl === avatar.src ? 'is-active' : undefined}
          disabled={disabled}
          onClick={() => {
            onAvatarChange({ url: avatar.src, ref: avatar.src });
            setAvatarPickerOpen(false);
          }}
        >
          <img src={avatar.src} alt="" />
        </ControlButton>
      ))}
    </div>
  );

  async function uploadAvatar(file: File) {
    if (!file.type.startsWith('image/')) {
      void message.warning('请选择图片文件');
      return false;
    }
    if (file.size > 2 * 1024 * 1024) {
      void message.warning('头像图片不能超过 2 MB');
      return false;
    }
    if (onAvatarUpload) {
      try {
        const ref = await onAvatarUpload(file);
        if (ref) {
          // Preview straight from the picked bytes; the attachment plane
          // holds the persisted copy referenced by `ref`.
          onAvatarChange({ url: URL.createObjectURL(file), ref });
          return false;
        }
      } catch (error) {
        const raw = error instanceof Error ? error.message.trim() : '';
        void message.error(
          raw && /[\u4e00-\u9fff]/u.test(raw) ? raw : interfaceCopy('头像上传失败')
        );
        return false;
      }
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        onAvatarChange({ url: reader.result, ref: null });
      }
    };
    reader.readAsDataURL(file);
    return false;
  }

  const modelField = hideModel ? null : (
    <Form.Item
      label={labelWithBadge(consoleMode ? '对话模型' : '默认模型', 'model')}
      name="modelCatalogId"
      className={consoleMode ? 'agent-config-model' : undefined}
    >
      <Select
        allowClear
        disabled={disabled || modelChanging}
        showSearch={{ optionFilterProp: 'searchLabel' }}
        loading={modelsLoading || modelChanging}
        status={modelExpired ? 'warning' : undefined}
        placeholder={
          modelExpired ? interfaceCopy('模型已失效') : interfaceCopy('选择用于调试和运行的模型')
        }
        options={models.map((model) => ({
          value: model.modelCatalogId,
          label: <ModelLabel model={model}>{model.displayName || model.modelId}</ModelLabel>,
          searchLabel: model.displayName || model.modelId,
          disabled: !model.modelCatalogId
        }))}
      />
    </Form.Item>
  );
  return (
    <section className="agent-conversation-config" aria-label={interfaceCopy('配置智能体')}>
      {/* The studio has no header of its own: this row is its way back, level with the debug pane's. */}
      {!consoleMode && onBack ? (
        <div className="agent-studio-config-bar">
          <Button type="text" htmlType="button" icon={<ArrowLeft size={16} />} onClick={onBack}>
            {interfaceCopy(backLabel ?? '返回智能体列表')}
          </Button>
        </div>
      ) : null}
      <Form
        key={syncKey}
        form={form}
        layout="vertical"
        size="middle"
        requiredMark={false}
        disabled={disabled}
        className="agent-conversation-form-shell"
        initialValues={{
          ...valuesFromSpec(spec, agentName, models, modelDependencyId),
          ...(sandboxLocked ? { sandbox: true } : {})
        }}
        onValuesChange={(changed) => {
          if ('modelCatalogId' in changed) {
            void changeModel(changed.modelCatalogId);
            return;
          }
          if (sandboxLocked && 'sandbox' in changed) {
            form.setFieldValue('sandbox', true);
            return;
          }
          const edited = aiEditedFields(changed as Record<string, unknown>);
          if (edited.length) onAiFieldEdit?.(edited);
          commit();
        }}
      >
        <div
          ref={configRef}
          className={[
            'agent-conversation-form',
            consoleMode ? 'is-console' : null,
            consoleMode ? `is-${consoleTab}` : null
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {consoleMode ? (
            <header className="agent-console-header">
              <span className="agent-config-icon" aria-hidden>
                <Bot size={22} />
              </span>
              <div className="agent-console-heading">
                <div className="agent-config-title">
                  <strong>{agentName}</strong>
                  <span>{dirty ? interfaceCopy('未保存') : interfaceCopy('草稿')}</span>
                </div>
                {statusLine ? <p>{statusLine}</p> : null}
              </div>
              <div className="agent-console-actions">
                {optimize}
                <Button type="text" htmlType="button" variant="outlined" onClick={onToggleDebug}>
                  {debugActive ? '返回配置' : '调试'}
                </Button>
                <SaveButton
                  variant="solid"
                  htmlType="button"
                  loading={saveLoading}
                  disabled={disabled || saveDisabled || publishLoading || modelChanging}
                  onClick={() =>
                    void form
                      .validateFields(['name'])
                      .then(onSave)
                      .catch(() => undefined)
                  }
                >
                  {saveText}
                </SaveButton>
                <Button
                  htmlType="button"
                  onClick={onBack}
                  aria-label={interfaceCopy(backLabel ?? '返回智能体列表')}
                >
                  {interfaceCopy(backLabel ?? '返回列表')}
                </Button>
                <Button
                  type="primary"
                  htmlType="button"
                  aria-label={publishLabel}
                  loading={publishLoading}
                  disabled={disabled || saveLoading || modelChanging || publishDisabled}
                  onClick={() =>
                    void form
                      .validateFields(['name'])
                      .then(onPublish)
                      .catch(() => undefined)
                  }
                >
                  {publishLabel === '发布' ? interfaceCopy('发布智能体') : publishLabel}
                </Button>
              </div>
            </header>
          ) : null}
          {consoleMode && !configHome ? (
            <InlineTabs
              className="agent-console-tabs"
              activeKey={consoleTab}
              onChange={setConsoleTab}
              classNames={{ content: 'agent-console-tab-content' }}
              items={[
                { key: 'config', label: '配置' },
                ...consoleSections.map(({ key, label }) => ({ key, label: interfaceCopy(label) }))
              ]}
            />
          ) : null}
          <div className="agent-conversation-scroll">
            <div className="agent-conversation-primary">
              {consoleMode ? (
                <div
                  className="agent-studio-identity-copy"
                  hidden={hidePane('config')}
                  data-description={showDescription}
                >
                  <h2>
                    {interfaceCopy('基础配置')}
                    <Button
                      type="link"
                      size="small"
                      htmlType="button"
                      aria-expanded={showDescription}
                      onClick={() => setShowDescription((value) => !value)}
                    >
                      {showDescription ? '收起描述' : '描述与多语言'}
                      <ChevronDown size={14} aria-hidden />
                    </Button>
                  </h2>
                  {identityAiBadge}
                  <AssetLocalizationFields
                    translationLabel={interfaceCopy('名称与描述的多语言')}
                    placeholderName={localizedAsset(spec.metadata, 'zh-CN').name || agentName}
                  />
                  {modelField}
                  {configHome ? (
                    <nav className="agent-config-links" aria-label={interfaceCopy('智能体配置')}>
                      {consoleSections.map(({ key, label, description, Icon }) => (
                        <ListItemButton
                          key={key}
                          className="agent-config-link"
                          aria-label={interfaceCopy(label)}
                          data-config-section={key}
                          onClick={() => setConsoleTab(key)}
                        >
                          <span className="agent-config-icon" aria-hidden>
                            <Icon size={19} />
                          </span>
                          <span>
                            <strong>{interfaceCopy(label)}</strong>
                            <small>{interfaceCopy(description)}</small>
                          </span>
                          <ChevronRight size={16} aria-hidden />
                        </ListItemButton>
                      ))}
                    </nav>
                  ) : null}
                </div>
              ) : (
                <div className="agent-studio-identity">
                  <div className="agent-studio-identity-avatar">
                    <Upload
                      accept="image/*"
                      className="agent-studio-avatar-uploader"
                      showUploadList={false}
                      beforeUpload={uploadAvatar}
                      disabled={disabled}
                    >
                      <ControlButton
                        htmlType="button"
                        inline
                        className="agent-studio-avatar-current"
                        aria-label={interfaceCopy('上传自定义头像')}
                        disabled={disabled}
                      >
                        <img src={avatarUrl || DEFAULT_AGENT_AVATARS[0].src} alt="" />
                        <span className="agent-studio-avatar-upload-overlay">
                          <ImagePlus size={16} aria-hidden />
                        </span>
                      </ControlButton>
                    </Upload>
                    <Popover
                      trigger="click"
                      placement="bottomLeft"
                      open={avatarPickerOpen && !disabled}
                      onOpenChange={setAvatarPickerOpen}
                      content={avatarLibrary}
                    >
                      <Button type="text" disabled={disabled} aria-expanded={avatarPickerOpen}>
                        {interfaceCopy('选择头像')}
                      </Button>
                    </Popover>
                  </div>

                  <div className="agent-studio-identity-copy">
                    {identityAiBadge}
                    <AssetLocalizationFields
                      translationLabel={interfaceCopy('多语言设置')}
                      placeholderName={localizedAsset(spec.metadata, 'zh-CN').name || agentName}
                    />
                  </div>
                </div>
              )}
              {consoleMode ? (
                <section
                  className="agent-appearance-pane"
                  aria-label="对话外观"
                  hidden={hidePane('appearance')}
                >
                  <div className="agent-appearance-editor">
                    <Form.Item className="agent-appearance-field" label="编辑语言">
                      <Select
                        value={editLocale}
                        onChange={setEditLocale}
                        disabled={disabled}
                        suffixIcon={<ChevronDown size={14} />}
                        options={appearanceLanguages.map((language) => ({
                          value: language.value,
                          label:
                            language.value === fallbackLocale
                              ? `${language.label} · 回退语言`
                              : language.label
                        }))}
                      />
                    </Form.Item>
                    <div className="agent-appearance-avatar-row">
                      <span className="agent-appearance-inline-label">头像</span>
                      <Popover
                        trigger="click"
                        placement="bottomLeft"
                        open={avatarPickerOpen && !disabled}
                        onOpenChange={setAvatarPickerOpen}
                        content={avatarLibrary}
                      >
                        <Button
                          type="text"
                          variant="outlined"
                          disabled={disabled}
                          aria-expanded={avatarPickerOpen}
                        >
                          {interfaceCopy('选择头像')}
                        </Button>
                      </Popover>
                      <Upload
                        accept="image/*"
                        showUploadList={false}
                        beforeUpload={uploadAvatar}
                        disabled={disabled}
                      >
                        <Button type="text" disabled={disabled}>
                          上传图片
                        </Button>
                      </Upload>
                    </div>
                    {editLocale === fallbackLocale ? (
                      <Form.Item
                        className="agent-appearance-field"
                        name="greeting"
                        label={labelWithBadge('欢迎语', 'greeting')}
                      >
                        <TextArea
                          aria-label={interfaceCopy('欢迎语')}
                          autoSize={{ minRows: 2, maxRows: 8 }}
                          maxLength={4000}
                        />
                      </Form.Item>
                    ) : (
                      <Form.Item
                        className="agent-appearance-field"
                        label={labelWithBadge('欢迎语', 'greeting')}
                      >
                        <AssetTranslationField
                          translationPath={['conversationI18n']}
                          locale={editLocale}
                          field="greeting"
                        >
                          <TextArea autoSize={{ minRows: 2, maxRows: 8 }} maxLength={4000} />
                        </AssetTranslationField>
                      </Form.Item>
                    )}
                    <Form.List name="suggestedQuestions">
                      {(fields, { add, remove }) => (
                        <div className="agent-appearance-questions">
                          {fields.map((field) => (
                            <div key={field.key} className="agent-appearance-question">
                              <div className="agent-appearance-question-head">
                                <span className="agent-appearance-question-label">
                                  {interfaceCopy('推荐问题')} {field.name + 1}
                                  {aiBadge('suggestedQuestions')}
                                </span>
                                <Button
                                  type="text"
                                  size="small"
                                  disabled={disabled}
                                  onClick={() => removeSuggestedQuestion(remove, field.name)}
                                >
                                  {interfaceCopy('移除')}
                                </Button>
                              </div>
                              {editLocale === fallbackLocale ? (
                                <Form.Item name={field.name} noStyle>
                                  <Input
                                    aria-label={`${interfaceCopy('推荐问题')} ${field.name + 1}`}
                                    maxLength={200}
                                  />
                                </Form.Item>
                              ) : (
                                <AssetTranslationField
                                  translationPath={['conversationI18n']}
                                  locale={editLocale}
                                  field={`suggestedQuestions.${field.name}`}
                                >
                                  <Input
                                    aria-label={`${interfaceCopy('推荐问题')} ${field.name + 1}`}
                                    maxLength={200}
                                  />
                                </AssetTranslationField>
                              )}
                            </div>
                          ))}
                          <Button
                            type="text"
                            className="agent-appearance-add"
                            disabled={disabled || fields.length >= 8}
                            onClick={() => add('')}
                          >
                            {interfaceCopy('添加推荐问题')}
                          </Button>
                          <p className="agent-appearance-hint">最多 8 条 · 每条最多 200 字符</p>
                        </div>
                      )}
                    </Form.List>
                  </div>
                  <aside className="agent-appearance-preview" aria-label="对话外观预览">
                    <p className="agent-appearance-preview-caption">
                      预览 · {appearanceLanguageLabel(editLocale)}
                    </p>
                    <strong className="agent-appearance-preview-name">{previewName}</strong>
                    {previewGreeting.trim() ? (
                      <p className="agent-appearance-preview-greeting">{previewGreeting}</p>
                    ) : null}
                    {previewQuestions.map((question, index) => (
                      <div key={index} className="agent-appearance-preview-chip">
                        {question}
                      </div>
                    ))}
                  </aside>
                </section>
              ) : (
                <div>
                  <Form.Item
                    className="agent-studio-greeting"
                    name="greeting"
                    label={labelWithBadge('欢迎语', 'greeting')}
                  >
                    <LocalizedTextInput
                      translationLabel={interfaceCopy('多语言设置')}
                      field="greeting"
                      translationPath={['conversationI18n']}
                      label={interfaceCopy('欢迎语')}
                      maxLength={4000}
                      multiline
                    />
                  </Form.Item>
                  <Form.List name="suggestedQuestions">
                    {(fields, { add, remove }) => (
                      <div>
                        {fields.map((field) => (
                          <div key={field.key} className="agent-studio-question">
                            <Form.Item
                              className="agent-studio-question-field"
                              name={field.name}
                              label={labelWithBadge('推荐问题', 'suggestedQuestions')}
                            >
                              <Input aria-label={interfaceCopy('推荐问题')} maxLength={200} />
                            </Form.Item>
                            <Button
                              type="text"
                              onClick={() => removeSuggestedQuestion(remove, field.name)}
                            >
                              {interfaceCopy('移除')}
                            </Button>
                          </div>
                        ))}
                        <Button
                          variant="outlined"
                          icon={<Plus size={16} />}
                          disabled={fields.length >= 8}
                          onClick={() => add('')}
                        >
                          {interfaceCopy('添加推荐问题')}
                        </Button>
                      </div>
                    )}
                  </Form.List>
                  <Form.Item noStyle shouldUpdate>
                    {() =>
                      (form.getFieldValue('suggestedQuestions') as string[] | undefined)?.map(
                        (_, index) => (
                          <TranslationFields
                            key={index}
                            label={
                              interfaceCopy('推荐问题') +
                              ' ' +
                              (index + 1) +
                              ' · ' +
                              interfaceCopy('多语言设置')
                            }
                          >
                            {(['zh-CN', 'en'] as const).map((locale) => (
                              <Form.Item
                                key={locale}
                                name={[
                                  'conversationI18n',
                                  'translations',
                                  locale,
                                  `suggestedQuestions.${index}`
                                ]}
                                label={`${interfaceCopy('推荐问题')} ${index + 1} · ${locale}`}
                              >
                                <Input maxLength={200} />
                              </Form.Item>
                            ))}
                          </TranslationFields>
                        )
                      )
                    }
                  </Form.Item>
                </div>
              )}
              <div
                className={consoleMode ? 'agent-console-instructions' : undefined}
                hidden={hidePane('config')}
                data-expanded={consoleMode && largePrompt}
              >
                {consoleMode && !hideSystemPrompt ? (
                  <Button
                    type="text"
                    htmlType="button"
                    className="agent-prompt-expand"
                    aria-expanded={largePrompt}
                    aria-label={largePrompt ? '收起智能体指令' : '展开智能体指令'}
                    onClick={() => setLargePrompt((value) => !value)}
                  >
                    {largePrompt ? (
                      <Minimize2 size={16} aria-hidden />
                    ) : (
                      <Maximize2 size={16} aria-hidden />
                    )}
                  </Button>
                ) : null}
                {hideSystemPrompt ? null : (
                  <Form.Item
                    label={labelWithBadge(
                      consoleMode ? '智能体指令' : '系统提示词',
                      'systemPrompt'
                    )}
                    name="systemPrompt"
                    className="agent-conversation-prompt"
                  >
                    <TextArea
                      autoSize={consoleMode ? false : { minRows: 5, maxRows: 14 }}
                      classNames={
                        consoleMode
                          ? {
                              root: 'agent-prompt-field',
                              textarea: 'agent-prompt-text',
                              count: 'agent-prompt-count'
                            }
                          : undefined
                      }
                      showCount={consoleMode ? { formatter: ({ count }) => count + ' 字' } : false}
                      maxLength={8_000}
                      placeholder={interfaceCopy('定义角色、任务与回答方式')}
                    />
                  </Form.Item>
                )}

                {!consoleMode && modelField}
                {configHome ? (
                  <>
                    <div className="agent-config-section-title">
                      <strong>{interfaceCopy('已配置能力')}</strong>
                      {sideCard ? (
                        <Popover
                          trigger="click"
                          placement="top"
                          content={
                            typeof sideCard === 'function'
                              ? sideCard(() => {
                                  setLargePrompt(false);
                                  setConsoleTab('versions');
                                })
                              : sideCard
                          }
                        >
                          <Button type="link" size="small" htmlType="button">
                            {interfaceCopy('当前使用')}
                            <ChevronDown size={14} aria-hidden />
                          </Button>
                        </Popover>
                      ) : null}
                    </div>
                    <ListItemButton
                      className="agent-config-link"
                      variant="card"
                      onClick={() => {
                        setLargePrompt(false);
                        setConsoleTab('permissions');
                      }}
                    >
                      <span className="agent-config-icon" aria-hidden>
                        <Puzzle size={19} />
                      </span>
                      <span>
                        <strong>
                          {capabilities
                            ? '已配置 ' + capabilities + ' 项能力'
                            : interfaceCopy('尚未配置能力')}
                        </strong>
                        <small>{interfaceCopy('插件、技能与工作流')}</small>
                      </span>
                      <ChevronRight size={16} aria-hidden />
                    </ListItemButton>
                  </>
                ) : null}
              </div>
            </div>

            {!hidePlugins ? (
              <section
                className="agent-studio-flat-section"
                aria-label={interfaceCopy('能力绑定')}
                hidden={hidePane('permissions')}
              >
                {consoleMode ? null : (
                  <header className="agent-studio-flat-heading">
                    <strong>{interfaceCopy('能力')}</strong>
                    <span>{interfaceCopy('按需选择智能体可以使用的资源')}</span>
                  </header>
                )}
                <PluginConfigSection
                  spec={spec}
                  tenantId={tenantId}
                  studioStorageKey={studioStorageKey}
                  currentAgentId={currentAgentId}
                  boundWorkflowId={boundWorkflowId}
                  draftWorkflowId={draftWorkflowId}
                  onDraftWorkflowChange={onDraftWorkflowChange}
                  aiToolSuggestions={aiToolSuggestions}
                  plugins={plugins}
                  skills={skills}
                  pluginsLoading={pluginsLoading}
                  skillsLoading={skillsLoading}
                  disabled={disabled}
                  workflowEditorHref={workflowEditorHref}
                  hideWorkflow={hideWorkflow}
                  hideHeader
                  simple
                  layout={consoleMode ? 'declaration' : 'rows'}
                  onPluginCatalogRequest={onPluginCatalogRequest}
                  onChange={onChange}
                />
              </section>
            ) : null}
            <section
              className="agent-studio-flat-section"
              aria-label={interfaceCopy('运行与智能体调用')}
              hidden={hidePane('permissions') && hidePane('runtime')}
            >
              {beforeRuntime}
              <RuntimeConfigSection disabled={disabled} sandboxLocked={sandboxLocked} showA2A>
                {runtimeRows}
              </RuntimeConfigSection>
              {afterRuntime}
              {consoleMode ? (
                <>
                  <p className="agent-console-note">
                    执行时会核对发起人的应用和资源授权。已开始的运行保留原版本绑定。
                  </p>
                </>
              ) : null}
            </section>
            {consoleMode ? <div hidden={hidePane('versions')}>{releasePanel}</div> : null}
            {consoleMode && (consoleTab === 'runtime' || consoleTab === 'versions')
              ? typeof sideCard === 'function'
                ? sideCard(() => setConsoleTab('versions'))
                : sideCard
              : null}
          </div>
        </div>
        {/* Console keeps save state in the header status line; the actionbar
            belongs to the studio surface whose only actions live down here. */}
        {!consoleMode ? (
          <footer className="agent-studio-actionbar">
            <StatusNotice
              as="span"
              tone={saveLoading ? 'loading' : dirty ? 'info' : currentAgentId ? 'success' : 'info'}
              className="agent-studio-save-state"
              role="status"
            >
              {saveLoading
                ? interfaceCopy('正在保存…')
                : dirty
                  ? interfaceCopy('未保存')
                  : currentAgentId
                    ? interfaceCopy('已保存')
                    : interfaceCopy('新建智能体')}
            </StatusNotice>
            <div className="agent-conversation-header-actions">
              {headerExtra}
              <Button
                type="text"
                htmlType="button"
                icon={<Rocket size={15} />}
                variant="outlined"
                loading={publishLoading}
                disabled={disabled || saveLoading || modelChanging || publishDisabled}
                onClick={() =>
                  void form
                    .validateFields(['name'])
                    .then(onPublish)
                    .catch(() => undefined)
                }
              >
                {publishLabel}
              </Button>
              <SaveButton
                variant="solid"
                htmlType="button"
                icon={<Save size={15} />}
                loading={saveLoading}
                disabled={disabled || saveDisabled || publishLoading || modelChanging}
                onClick={() =>
                  void form
                    .validateFields(['name'])
                    .then(onSave)
                    .catch(() => undefined)
                }
              >
                {saveText}
              </SaveButton>
            </div>
          </footer>
        ) : null}
      </Form>
    </section>
  );
}

import { ContentState } from '@keeco/components/basic/ContentState';
import { SlotOutlet } from './PluginSurface';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type {
  AgentInputComposerCommand,
  AgentInputComposerModelSource,
  AgentInputComposerPluginOption
} from '@keeco/shared/pluginUI/composer';
import { SpectrumIcon, spectrumIcons } from '@keeco/shared/icons/SpectrumIcon';
import { CapabilityCatalogMark } from '@keeco/shared/icons/CapabilityCatalogMark';
import { SessionPluginReferenceStrip, type DraftPluginReference } from './SessionPluginReference';
import { MobileComposerMenu, type MobileComposerMenuAction } from './MobileComposerMenu';
import sendIcon from '../../shared/assets/mobile/composer/send.svg';
import { MobileComposerAttachments } from '../mobile/MobileComposerAttachments';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { EnterpriseResourceMark } from '../basic/EnterpriseResourceMark';
import {
  useComposerCommandCatalog,
  useReservedComposerCommands,
  useCommandCatalogDemand
} from './ComposerCommandCatalog';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { useDesktopWindow } from './DesktopWindowContext';
import { Button, ConfirmActionButton, InputNumber, Modal, Popover } from '@keeco/components/basic';
import { BorderlessButtons } from '@keeco/components/basic/Controls';
import type { LucideIcon } from 'lucide-react';
import {
  AlertCircle,
  AppWindow,
  ArrowUp,
  AtSign,
  Bot,
  Camera,
  Mic,
  Monitor,
  ScanLine,
  Video,
  ClipboardList,
  Image as ImageIcon,
  Inbox,
  Download,
  Share2,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsUpDown,
  CornerDownRight,
  FileCode,
  FileImage,
  FileJson,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  GitFork,
  ListPlus,
  ListTodo,
  LoaderCircle,
  MessageSquare,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Target,
  Plus,
  Presentation,
  RotateCcw,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  TerminalSquare,
  Trash2,
  WandSparkles,
  X,
  ZoomIn
} from 'lucide-react';
import {
  createContext,
  useCallback,
  useContext,
  useId,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject
} from 'react';
import { createPortal } from 'react-dom';
import type {
  AgentAttachmentView,
  ModelParameterControl,
  ModelParameterValue
} from '../../shared/api';
import type { CollaborationRuntimeStatus } from '@keeco/shared/api/types/collaborationRuntime';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveModelProviderLogo } from '@keeco/shared/brandLogos';
import { sessionParameterDefaults } from '@keeco/contracts/omniroute/model-parameters';
import { composerModelParameters } from '../../shared/modelParameters';
import { composerModelMarks } from '../../shared/composerModelCapabilities';
import { useMobileForm } from '../../shared/hooks/useMobileForm';
import {
  MobileComposerPrimaryActionContext,
  MobileHomeComposerContext
} from '../mobile/MobileHomeComposerContext';
import { AgentComposer, AgentComposerInput, AgentComposerToolbar } from './AgentComposer';
import './AgentInputComposer.css';
import '../mobile/MobileHomeComposer.css';
import { RuntimeModeMenu, type RuntimeModeControl } from './RuntimeModeMenu';
import { taskModeName, type TaskModeSelection } from './TaskModeControl';
import {
  AGENT_COMPOSER_FILE_ACCEPT,
  composerAttachmentKind,
  dataTransferHasFiles,
  filesFromClipboard,
  filesFromDataTransfer,
  formatAttachmentSize,
  isImageComposerAttachment,
  type ComposerAttachmentKind
} from './composerAttachments';
import { useComposerOverlayPosition } from './composerOverlayPosition';
import {
  COMPOSER_SKILL_CATALOG,
  composerAgentToken,
  composerCommandToken,
  composerModeToken,
  composerSkillToken,
  composerTokenIndex,
  insertComposerToken,
  removeComposerToken
} from './composerTags';

type ModelMenuView = 'root' | 'providers' | 'parameter';
type ModelProviderPlacement = 'left' | 'right' | 'inline';

export type AgentInputComposerPermissionMode =
  'always_ask' | 'on_demand' | 'on_risk' | 'full_access';
export type AgentInputComposerThinkingMode = 'low' | 'standard' | 'high';
export type AgentInputComposerSpeedMode = 'fast' | 'balanced' | 'stable';
export type AgentInputComposerCollaborationMode = 'adaptive' | 'focused' | 'parallel';

export interface AgentInputComposerParticipant {
  installationId?: string;
  installationRevisionId?: string;
  id: string;
  kind: 'agent';
  name: string;
  description?: string;
}

export interface AgentInputComposerMessageReference {
  id: string;
  role: 'user' | 'assistant';
  author: string;
  content: string;
}

export interface AgentInputComposerContentReferenceItem {
  id: string;
  text: string;
}

export interface AgentInputComposerContentReference {
  id: string;
  title: string;
  location: string;
  detail?: string;
  items: AgentInputComposerContentReferenceItem[];
}

interface ComposerTrigger {
  kind: 'mention' | 'slash' | 'plus' | 'skill';
  query: string;
  start: number;
  end: number;
}

const collaborationModeLabels: Record<AgentInputComposerCollaborationMode, string> = {
  adaptive: 'ReAct',
  get focused() {
    return interfaceCopy('顺序执行');
  },
  get parallel() {
    return interfaceCopy('依赖并行');
  }
};

const collaborationModeDescriptions: Record<AgentInputComposerCollaborationMode, string> = {
  get adaptive() {
    return interfaceCopy('执行一个动作，读取实际结果后再决定下一步');
  },
  get focused() {
    return interfaceCopy('同时只运行一项任务，结束后再启动下一项');
  },
  get parallel() {
    return interfaceCopy('建立调用依赖图，同时执行已就绪的调用');
  }
};

const collaborationModeOptions: AgentInputComposerCollaborationMode[] = [
  'adaptive',
  'focused',
  'parallel'
];

const collaborationModeIcons: Record<AgentInputComposerCollaborationMode, LucideIcon> = {
  adaptive: WandSparkles,
  focused: ListTodo,
  parallel: GitFork
};

const composerQuickCommands = COMPOSER_SKILL_CATALOG;

export interface AgentInputComposerFeatures {
  suggestions: boolean;
  extensions: boolean;
  runtimeModes: boolean;
  files: boolean;
  agents: boolean;
  quickCommands: boolean;
  permission: boolean;
  model: boolean;
  pluginActions: boolean;
  submit: boolean;
}

const defaultFeatures: AgentInputComposerFeatures = {
  suggestions: true,
  extensions: true,
  runtimeModes: true,
  files: true,
  agents: true,
  quickCommands: true,
  permission: true,
  model: true,
  pluginActions: true,
  submit: true
};

export type {
  AgentInputComposerCommand,
  AgentInputComposerModelSource,
  AgentInputComposerPluginOption
} from '@keeco/shared/pluginUI/composer';

interface AgentInputComposerModelOption {
  modelOrigin?: import('@keeco/contracts').ModelOrigin;
  enterpriseProvided?: boolean;
  personalDirect?: boolean;
  unavailableReason?: string;
  value: string;
  label: string;
  providerName: string;
  providerKey?: string;
  logoCandidates: string[];
  searchText: string;
  capabilities?: string;
  marks?: readonly string[];
  system?: boolean;
}

export interface AgentInputComposerProviderSource {
  modelOrigin?: import('@keeco/contracts').ModelOrigin;
  id: string;
  name: string;
  alias?: string;
  providerKey?: string;
  personal?: boolean;
  modelsLoaded?: boolean;
  loading?: boolean;
  error?: string;
  warning?: string;
}

interface AgentInputComposerModelProvider extends Omit<AgentInputComposerProviderSource, 'id'> {
  key: string;
  name: string;
  logoCandidates: string[];
  models: AgentInputComposerModelOption[];
}

export interface AgentInputComposerAttachment {
  localId: string;
  name: string;
  mediaType: string;
  sizeBytes: number;
  state: 'uploading' | 'ready' | 'error';
  attachment?: AgentAttachmentView;
  previewUrl?: string;
  error?: string;
}

export interface AgentInputComposerAgent {
  installationId?: string;
  installationRevisionId?: string;
  iconUrl?: string;
  badge?: string;
  tags?: readonly string[];
  aliases?: readonly string[];
  disabled?: boolean;
  actionLabel?: string;
  onUnavailable?: () => void;
  enterpriseProvided?: boolean;
  id: string;
  name: string;
  description?: string;
}

function agentParticipant(agent: AgentInputComposerAgent): AgentInputComposerParticipant {
  return {
    id: agent.id,
    kind: 'agent',
    name: agent.name,
    description: agent.description,
    ...(agent.installationId ? { installationId: agent.installationId } : {}),
    ...(agent.installationRevisionId
      ? { installationRevisionId: agent.installationRevisionId }
      : {})
  };
}
function sameAgentSelection(a: AgentInputComposerAgent, b: AgentInputComposerAgent) {
  return (
    a.id === b.id &&
    a.installationId === b.installationId &&
    a.installationRevisionId === b.installationRevisionId
  );
}

export interface AgentInputComposerExecutionAction {
  visible?: boolean;
  pending?: boolean;
  disabled?: boolean;
  label?: string;
  pendingLabel?: string;
  title?: string;
  onAction: () => void;
}

export interface AgentInputComposerDraftItem {
  id: string;
  text: string;
}

export interface AgentInputComposerExecution {
  busy: boolean;
  append?: {
    pending?: boolean;
    disabled?: boolean;
    /** Clears local candidate drafts when the collaboration identity changes. */
    queueKey?: string;
    onSteer: (text: string) => void | Promise<boolean | void>;
    onQueue: (text: string) => void | Promise<boolean | void>;
  };
  pause?: AgentInputComposerExecutionAction;
  continue?: AgentInputComposerExecutionAction;
  stop?: AgentInputComposerExecutionAction;
}

export type AgentInputComposerPluginControl = {
  count: number;
  accessibleLabel?: string;
  label?: string;
  detail?: string;
  disabled?: boolean;
  /** Shared session composition surface owned by the application controller. */
  panel?: ReactNode;
  summary?: ReactNode;
  references?: readonly DraftPluginReference[];
  selectionPrompt?: string;
  palette?: {
    plugins: readonly AgentInputComposerPluginOption[];
    operations?: readonly AgentInputComposerPluginOption[];
    loading: boolean;
    error?: string;
    onBrowse(visible: boolean): void;
    onRetry(): void;
  };
} & (
  { onOpen: () => void; capabilityGroupId?: never } | { capabilityGroupId: string; onOpen?: never }
);

export type AgentInputComposerSlotAction = import('@keeco/client-ui').ComposerAction;

function composerHostCommandDescription(command: AgentInputComposerCommand): string {
  return `${command.command ?? composerCommandToken(command.id)} · ${command.description}`;
}

export interface AgentInputComposerExtensionAction {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
  disabled?: boolean;
  onSelect: () => void;
}

export interface AgentInputComposerCapabilityItem {
  enterpriseProvided?: boolean;
  icon?: string;
  id: string;
  name: string;
  description?: string;
  /** Sub-heading the item is listed under, e.g. the plugin that provides a tool. */
  group?: string;
  /** One compact plugin chip for related operations; each stays editable in the picker. */
  selectionGroup?: { id: string; name: string };
  selected: boolean;
  disabled?: boolean;
  /** A selected item that can no longer be sent as-is; shown on its chip. */
  warning?: string;
  /** False for a skill a person cannot name in a message on its own, such as a plugin's own skill. */
  userInvocable?: boolean;
}

/**
 * One kind of per-turn capability (skills, tools, …). The same group drives the
 * `+` flyout, the `/` search and the chips inside the input box, so every kind is
 * picked, shown and removed the same way.
 */
export interface AgentInputComposerCapabilityGroup {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
  items: readonly AgentInputComposerCapabilityItem[];
  loading?: boolean;
  error?: string;
  emptyText?: string;
  /** Whole group unavailable for this turn; selected items can still be removed. */
  disabledReason?: string;
  limit?: number;
  /** Called when the user starts browsing, so catalogs can load lazily. */
  onOpen?: () => void;
  onReload?: () => void;
  onToggle: (item: AgentInputComposerCapabilityItem, selected: boolean) => void;
}

export interface AgentInputComposerProps {
  selectedCommand?: { item: AgentInputComposerCommand; onRemove(): void };
  ariaLabel?: string;
  className?: string;
  density?: 'comfortable' | 'compact';
  surfaceClassName?: string;
  settingsPlacement?: 'start' | 'end';
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  inputAriaLabel?: string;
  inputDisabled?: boolean;
  value: string;
  onValueChange: (value: string) => void;
  onSubmit: () => void | Promise<void>;
  /** The same draft with the opposite delivery: ⌘/Ctrl+Enter or a modified send click. */
  onModifiedSubmit?: () => void | Promise<void>;
  placeholder?: string;
  features?: Partial<AgentInputComposerFeatures>;
  suggestions?: readonly string[];
  onSuggestionSelect?: (suggestion: string) => void;
  interactionContent?: ReactNode;
  /** Rendered flush on top of the input box; the two share one border line. */
  attachedTop?: ReactNode;
  /** Lightweight context selectors above the input, separate from waiting panels. */
  contextControls?: ReactNode;
  /** The conversation header hosts the project control; both must be set to render. */
  projectHeaderSlot?: HTMLElement | null;
  projectHeaderControl?: ReactNode;
  connection?: {
    status: CollaborationRuntimeStatus;
    label: string;
  };
  commands?: readonly AgentInputComposerCommand[];
  extensionActions?: readonly AgentInputComposerExtensionAction[];
  capabilities?: readonly AgentInputComposerCapabilityGroup[];
  onCommandSelect?: (command: AgentInputComposerCommand) => void | Promise<void>;
  pluginControl?: AgentInputComposerPluginControl;
  leadingChrome?: ReactNode;
  /** Context staged with this message, rendered inside the input surface. */
  inputContext?: ReactNode;
  /** Sendable context rendered by the host, such as target annotations. */
  hasAdditionalContent?: boolean;
  headerActions?: ReactNode;
  headerActionsAlign?: 'start' | 'end';
  usageMeter?: ReactNode;
  agents?: AgentInputComposerAgent[];
  agentsLoading?: boolean;
  onCatalogViewChange?: (view: ComposerTrigger['kind'] | undefined) => void;
  onModelMenuChange?: (open: boolean) => void;
  folderMentions?: readonly string[];
  selectedParticipants?: AgentInputComposerParticipant[];
  onSelectedParticipantsChange?: (participants: AgentInputComposerParticipant[]) => void;
  attachments?: AgentInputComposerAttachment[];
  onFilesSelected?: (files: File[]) => void | Promise<void>;
  onSelectFiles?: ((onImported?: () => void) => void) | undefined;
  incomingShare?: { draft: string; remote: boolean; receive: () => void } | undefined;
  onExportAttachments?: (() => void) | undefined;
  onShareAttachments?: (() => void) | undefined;
  /** On a native host an absent action must never fall back to a browser capture. */
  nativeCapture?:
    | Partial<Record<'photo' | 'video' | 'screen' | 'audio' | 'scan', (() => void) | undefined>>
    | undefined;
  onSelectPhotos?: (() => void) | undefined;
  attachmentPickerBusy?: boolean;
  onAttachmentPreview?: (attachment: AgentAttachmentView) => void;
  onAttachmentRemove?: (localId: string) => void;
  messageReferences?: AgentInputComposerMessageReference[];
  onMessageReferenceRemove?: (reference: AgentInputComposerMessageReference) => void;
  contentReferences?: AgentInputComposerContentReference[];
  onContentReferenceSelect?: (reference: AgentInputComposerContentReference) => void;
  onContentReferenceRemove?: (reference: AgentInputComposerContentReference) => void;
  onContentReferenceItemChange?: (
    reference: AgentInputComposerContentReference,
    itemId: string,
    text: string
  ) => void;
  onContentReferenceItemCommit?: (
    reference: AgentInputComposerContentReference,
    itemId: string,
    text: string
  ) => void;
  onContentReferenceItemRemove?: (
    reference: AgentInputComposerContentReference,
    itemId: string
  ) => void;
  /** Trusted actions rendered by registered composer slots. */
  slotActions?: readonly AgentInputComposerSlotAction[];
  slotActionsLabel?: string;
  onConfigureActions?: () => void;
  /** A plugin-supplied reason for disabling its composer actions. */
  slotDisabledReason?: string;
  collaborationMode?: AgentInputComposerCollaborationMode;
  runtimeModes?: RuntimeModeControl;
  taskMode?: TaskModeSelection;
  compact?: { disabledReason?: string; pending?: boolean; onExecute(): void };
  onCollaborationModeChange?: (mode: AgentInputComposerCollaborationMode) => void;
  permission?: AgentInputComposerPermissionMode;
  /** The current run is persisting a permission change. */
  permissionPending?: boolean;
  permissionStatus?: 'unconfirmed' | 'remote';
  permissionSessionId?: string;
  permissionRunId?: string;
  onPermissionChange?: (permission: AgentInputComposerPermissionMode) => void;
  onOpenPermissionDocs?: () => void;
  models?: readonly AgentInputComposerModelSource[];
  modelProviders?: readonly AgentInputComposerProviderSource[];
  modelProvidersError?: string;
  onModelProvidersReload?: () => void;
  onModelProviderSelect?: (providerId: string) => void;
  modelsLoading?: boolean;
  modelsError?: string;
  /** The directory loaded, but the current selection cannot run. */
  modelUnavailableReason?: string;
  modelExpired?: boolean;
  /** Let a parent handle submission when the model catalog requires an action such as login. */
  allowSubmitWithModelError?: boolean;
  onModelsReload?: () => void;
  onModelsConfigure?: () => void;
  modelId?: string;
  /** The host offers automatic selection for new tasks in this composer. */
  automaticModelMode?: 'auto' | 'observe' | undefined;
  defaultModelLabel?: string;
  defaultModelOrigin?: import('@keeco/contracts').ModelOrigin;
  defaultModelId?: string;
  /** The default or automatic selection is still loading, so defer the first-model fallback. */
  defaultModelPending?: boolean;
  /** Display a model owned by an enclosing editor without offering per-turn overrides. */
  modelReadOnly?: boolean;
  onModelChange?: (modelId: string) => void;
  /** A catalog fallback is not an explicit choice to reroute an active task. */
  onModelFallback?: (modelId: string) => void;
  thinking?: AgentInputComposerThinkingMode;
  onThinkingChange?: (thinking: AgentInputComposerThinkingMode) => void;
  speed?: AgentInputComposerSpeedMode;
  onSpeedChange?: (speed: AgentInputComposerSpeedMode) => void;
  modelParameters?: Readonly<Record<string, ModelParameterValue>>;
  onModelParameterChange?: (id: string, value: ModelParameterValue | undefined) => void;
  execution?: AgentInputComposerExecution;
  /** Keep the collaboration composer on one send/interrupt control. */
  actionLayout?: 'full' | 'single';
  /** Independent recovery shown above the input panel. The draft stays in the field. */
  alert?: {
    message: string;
    actionLabel?: string;
    onAction?: () => void;
    onDismiss?: () => void;
  };
  submitLabel?: string;
  submitPending?: boolean;
  submitDisabled?: boolean;
}

export const InsetComposerContext = createContext(false);

export function AgentInputComposer({
  selectedCommand,
  actionLayout = 'full',
  agents = [],
  agentsLoading = false,
  onCatalogViewChange,
  onModelMenuChange,
  folderMentions = [],
  ariaLabel = interfaceCopy('消息输入区'),
  attachedTop,
  contextControls,
  projectHeaderSlot,
  projectHeaderControl,
  attachments = [],
  className,
  pluginControl,
  leadingChrome,
  inputContext,
  hasAdditionalContent = false,
  headerActions,
  headerActionsAlign = 'end',
  usageMeter,
  connection,
  collaborationMode = 'adaptive',
  runtimeModes,
  commands: suppliedCommands = [],
  extensionActions = [],
  capabilities = [],
  contentReferences = [],
  density = 'comfortable',
  execution,
  features,
  inputAriaLabel = interfaceCopy('消息输入'),
  inputDisabled = false,
  inputRef,
  interactionContent,
  messageReferences = [],
  modelId = 'auto',
  automaticModelMode,
  defaultModelId,
  defaultModelPending = false,
  modelReadOnly = false,
  models = [],
  modelProviders: suppliedModelProviders = [],
  modelProvidersError,
  onModelProvidersReload,
  onModelProviderSelect,
  modelsLoading = false,
  modelsError,
  modelUnavailableReason,
  modelExpired,
  allowSubmitWithModelError = false,
  onModelsReload,
  onModelsConfigure,
  modelParameters = {},
  onModelParameterChange,
  onAttachmentPreview,
  onAttachmentRemove: removeDraftAttachment,
  onContentReferenceItemChange,
  onContentReferenceItemCommit,
  onContentReferenceItemRemove,
  onContentReferenceRemove,
  onContentReferenceSelect,
  onFilesSelected,
  onSelectFiles,
  incomingShare,
  onExportAttachments,
  onShareAttachments,
  nativeCapture,
  onSelectPhotos,
  attachmentPickerBusy = false,
  onMessageReferenceRemove,
  slotActions = [],
  slotActionsLabel,
  onConfigureActions,
  slotDisabledReason,
  onCollaborationModeChange = () => undefined,
  onModelChange = () => undefined,
  onModelFallback = onModelChange,
  onOpenPermissionDocs,
  onPermissionChange = () => undefined,
  permissionPending = false,
  permissionStatus,
  permissionSessionId,
  permissionRunId,
  taskMode,
  compact,
  onSelectedParticipantsChange,
  onSuggestionSelect,
  onSpeedChange,
  onSubmit: submitMessage,
  onModifiedSubmit,
  onThinkingChange,
  onValueChange,
  permission = 'on_risk',
  placeholder = interfaceCopy(
    '描述你想完成的目标，可用 @ 指定智能体、输入 / 使用快捷指令，或输入 + 添加文件…'
  ),
  selectedParticipants = [],
  speed = 'balanced',
  suggestions = [],
  alert,
  submitLabel = interfaceCopy('发送消息'),
  submitDisabled,
  submitPending = false,
  surfaceClassName,
  settingsPlacement = 'end',
  thinking = 'standard',
  value
}: AgentInputComposerProps) {
  const interfaceLanguage = useInterfaceLanguage();
  const inset = useContext(InsetComposerContext);
  void interfaceLanguage;
  const enabled = { ...defaultFeatures, ...features };
  const onAttachmentRemove = submitPending ? undefined : removeDraftAttachment;
  const mobile = useMobileForm();
  const mobileSurface = useContext(MobileHomeComposerContext);
  const mobileHome = Boolean(mobileSurface && mobile);
  const [mobileEditing, setMobileEditing] = useState(false);
  const [dismissedAlertKey, setDismissedAlertKey] = useState<string>();
  useEffect(() => {
    setMobileEditing(false);
  }, [mobile]);
  const visibleRuntimeMode =
    runtimeModes?.selected?.id !== runtimeModes?.catalog?.defaultId
      ? runtimeModes?.selected
      : undefined;
  const ownInputRef = useRef<HTMLTextAreaElement>(null);
  const composerInputRef = inputRef ?? ownInputRef;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceFileId = useRef<string | null>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const paletteRef = useRef<HTMLDivElement>(null);
  const plusTriggerRef = useRef<HTMLButtonElement>(null);
  const caretRef = useRef(0);
  const fileDragDepthRef = useRef(0);
  const [fileDropActive, setFileDropActive] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  /** `+` 面板级联：当前展开的文件夹（仅 addMenu 分支使用；其余面板恒为 null）。 */
  const [cascadeFolder, setCascadeFolder] = useState<
    'plugins' | 'skills' | 'commands' | 'agents' | null
  >(null);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const [pluginMenuOpen, setPluginMenuOpen] = useState(false);
  const [pluginListOpen, setPluginListOpen] = useState(false);
  const hasPluginReferences = Boolean(pluginControl?.references?.length);
  useEffect(() => {
    if (!hasPluginReferences) setPluginListOpen(false);
  }, [hasPluginReferences]);
  const permissionOwner = JSON.stringify([permissionSessionId, permissionRunId]);
  const [confirmOwner, setConfirmOwner] = useState<string | null>(null);
  const fullAccessConfirmOpen = confirmOwner === permissionOwner;
  const setFullAccessConfirmOpen = (open: boolean) =>
    setConfirmOwner(open ? permissionOwner : null);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const catalog = useComposerCommandCatalog();
  const reservedCommands = useReservedComposerCommands();
  const commands: readonly AgentInputComposerCommand[] = [
    ...catalog.map(({ icon, ...definition }): AgentInputComposerCommand => {
      const action = definition.action;
      let disabledReason: string | undefined;
      let selected = false;
      let pending = false;
      let commandIcon: LucideIcon = TerminalSquare;
      let execute: () => void = () => {};
      if (action.type === 'task-mode') {
        commandIcon = { ask: MessageSquare, plan: ClipboardList, execute: Play }[action.mode];
        disabledReason = taskMode
          ? (taskMode.disabledReason ?? taskMode.unavailableModes?.[action.mode])
          : interfaceCopy('当前输入不支持切换任务方式');
        selected = !taskMode?.goal?.active && taskMode?.value === action.mode;
        execute = () => {
          taskMode?.onChange(action.mode);
          composerInputRef.current?.focus({ preventScroll: true });
        };
      } else if (action.type === 'goal') {
        commandIcon = Target;
        disabledReason = taskMode?.goal
          ? (taskMode.disabledReason ?? taskMode.goal.disabledReason)
          : interfaceCopy('当前输入不支持目标');
        selected = Boolean(taskMode?.goal?.active);
        execute = () => taskMode?.goal?.onSelect();
      } else if (action.type === 'compact') {
        disabledReason = compact
          ? compact.disabledReason
          : interfaceCopy('当前输入没有可压缩的会话历史');
        pending = Boolean(compact?.pending);
        execute = () => compact?.onExecute();
      } else if (action.type === 'permission') {
        commandIcon = ShieldCheck;
        disabledReason = !enabled.permission
          ? interfaceCopy('当前输入不支持权限设置')
          : permissionPending
            ? interfaceCopy('正在更新权限')
            : undefined;
        execute = () => {
          if (mobile) setMobileEditing(true);
          setPermissionOpen(true);
        };
      }
      return {
        ...definition,
        icon: commandIcon,
        ...(icon ? { packageIcon: icon } : {}),
        selected,
        pending,
        pendingName: interfaceCopy('正在压缩…'),
        disabled: inputDisabled || Boolean(disabledReason),
        description: disabledReason ?? definition.description,
        onExecute: execute
      };
    }),
    ...suppliedCommands.filter((command) => !catalog.some((entry) => entry.id === command.id))
  ];
  const trimmedValue = value.trim();
  const localCommand = commands.find(
    (command) =>
      command.onExecute && trimmedValue === (command.command ?? composerCommandToken(command.id))
  );
  const unavailableCommand = reservedCommands.includes(trimmedValue) && !localCommand;
  function onSubmit() {
    if (unavailableCommand) return;
    if (localCommand) {
      selectComposerCommand(localCommand);
      return;
    }
    return submitMessage();
  }

  const foreground = useDesktopWindow()?.foreground;
  useEffect(() => {
    const closeMenus = () => {
      setPlusMenuOpen(false);
      setModelMenuOpen(false);
      setPluginMenuOpen(false);
      setPermissionOpen(false);
      setMobileEditing(false);
    };
    if (foreground === false) closeMenus();
    // React Activity retains the draft but disconnects effects while the page is hidden.
    return closeMenus;
  }, [foreground]);
  const [modelMenuView, setModelMenuView] = useState<ModelMenuView>('root');
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const modelProviderTriggerRef = useRef<HTMLButtonElement>(null);
  const modelProviderPanelRef = useRef<HTMLElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const focusProviderPanel = useRef(false);
  const keepModelMenuFocus = useRef(false);
  const [providerPlacement, setProviderPlacement] = useState<ModelProviderPlacement>('left');
  useEffect(() => {
    if (!modelMenuOpen) return;
    if (keepModelMenuFocus.current) {
      keepModelMenuFocus.current = false;
      return;
    }
    if (modelMenuView === 'providers' && !focusProviderPanel.current) return;
    focusProviderPanel.current = false;
    const frame = requestAnimationFrame(() => {
      const container = modelMenuView === 'providers' ? modelProviderPanelRef : modelMenuRef;
      container.current?.querySelector<HTMLElement>('button:not(:disabled), input')?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [modelMenuOpen, modelMenuView]);
  const [activeParameterId, setActiveParameterId] = useState<string>();
  const [modelProviderKey, setModelProviderKey] = useState<string>();
  const [modelSearch, setModelSearch] = useState('');
  const [expandedContentReferenceId, setExpandedContentReferenceId] = useState<string>();
  const draftIdRef = useRef(0);
  const [draftQueue, setDraftQueue] = useState<AgentInputComposerDraftItem[]>([]);
  const [dispatchingDraftId, setDispatchingDraftId] = useState<string>();
  const [openDraftActionId, setOpenDraftActionId] = useState<string>();
  const [agentHelpOpen, setAgentHelpOpen] = useState(false);
  const slotScope = useId();
  useEffect(() => {
    if (
      expandedContentReferenceId &&
      !contentReferences.some((reference) => reference.id === expandedContentReferenceId)
    ) {
      setExpandedContentReferenceId(undefined);
    }
  }, [contentReferences, expandedContentReferenceId]);
  useEffect(() => {
    setDraftQueue([]);
    setDispatchingDraftId(undefined);
    setOpenDraftActionId(undefined);
  }, [execution?.append?.queueKey]);

  const modelOptions = useMemo<AgentInputComposerModelOption[]>(
    () =>
      models.map((model) => {
        const providerName = model.providerName || model.modelVendor || interfaceCopy('未知供应商');
        // Older connected catalogs expose only the connection ID here. Keep
        // their named providers separate; this key is UI grouping, never a resource ID.
        const providerKey = model.modelId.startsWith('connected/')
          ? JSON.stringify([model.providerId ?? model.providerKey, providerName])
          : model.providerId || model.providerKey || providerName;
        const logoCandidates = [
          model.displayName,
          model.modelId,
          model.upstreamModelId,
          model.modelVendor,
          model.providerName,
          model.providerId,
          model.providerKey,
          model.providerKind,
          model.baseUrl
        ].filter((candidate): candidate is string => Boolean(candidate));
        const label = model.displayName || model.modelId;
        return {
          value: model.modelCatalogId || model.modelId,
          label,
          providerName,
          providerKey,
          unavailableReason: model.unavailableReason,
          personalDirect: model.personalDirect,
          enterpriseProvided: model.enterpriseProvided,
          modelOrigin: model.modelOrigin,
          marks: composerModelMarks(model),
          logoCandidates,
          searchText: [label, model.modelId, model.upstreamModelId, providerName]
            .filter(Boolean)
            .join(' ')
            .toLocaleLowerCase()
        };
      }),
    [models, interfaceLanguage]
  );
  const modelProviders = useMemo<AgentInputComposerModelProvider[]>(() => {
    const grouped = new Map<string, AgentInputComposerModelProvider>();
    suppliedModelProviders.forEach((provider) => {
      grouped.set(provider.id, {
        ...provider,
        key: provider.id,
        logoCandidates: [provider.providerKey || '', provider.name],
        models: []
      });
    });
    modelOptions.forEach((option) => {
      if (option.system || !option.providerKey) return;
      const current = grouped.get(option.providerKey);
      if (current) {
        current.models.push(option);
        return;
      }
      grouped.set(option.providerKey, {
        key: option.providerKey,
        name: option.providerName,
        modelOrigin: option.modelOrigin,
        personal: option.personalDirect,
        modelsLoaded: true,
        logoCandidates: option.logoCandidates,
        models: [option]
      });
    });
    return [...grouped.values()].sort(
      (left, right) =>
        left.name.localeCompare(right.name, interfaceLocale()) || left.key.localeCompare(right.key)
    );
  }, [modelOptions, suppliedModelProviders, interfaceLanguage]);
  const selectedModelOption = modelOptions.find((option) => option.value === modelId);
  const matchedDefault = defaultModelId
    ? modelOptions.find((option) => option.value === defaultModelId && !option.unavailableReason)
    : undefined;
  const effectiveModelId =
    modelId === 'auto' ? (matchedDefault?.value ?? defaultModelId ?? modelId) : modelId;
  const effectiveModelOption =
    modelOptions.find((option) => option.value === effectiveModelId && !option.unavailableReason) ??
    (modelId === 'auto' ? undefined : selectedModelOption);
  const fallbackModelId = modelOptions.find((option) => !option.unavailableReason)?.value;
  useEffect(() => {
    if (
      modelReadOnly ||
      permissionStatus === 'remote' ||
      automaticModelMode ||
      modelsLoading ||
      defaultModelPending ||
      modelId !== 'auto' ||
      matchedDefault
    )
      return;
    if (!fallbackModelId) return;
    const personal = /^personal\/([^/]+)\//.exec(defaultModelId ?? '');
    if (
      personal &&
      !modelOptions.some((option) => option.value === defaultModelId) &&
      suppliedModelProviders.some(
        (provider) => provider.id === personal[1] && !provider.modelsLoaded && !provider.error
      )
    )
      return;
    onModelFallback(fallbackModelId);
  }, [
    automaticModelMode,
    defaultModelId,
    defaultModelPending,
    fallbackModelId,
    matchedDefault,
    modelId,
    modelOptions,
    modelReadOnly,
    permissionStatus,
    modelsLoading,
    onModelFallback,
    suppliedModelProviders
  ]);
  const personalModelReference = /^personal\/([^/]+)\/(.+)$/.exec(effectiveModelId);
  const personalProviderId = personalModelReference?.[1];
  const restoredProviderRequests = useRef(new Set<string>());
  const personalProviderAvailable = suppliedModelProviders.some(
    (provider) => provider.id === personalProviderId
  );
  useEffect(() => {
    if (
      !personalProviderId ||
      !personalProviderAvailable ||
      models.some((model) => (model.modelCatalogId || model.modelId) === effectiveModelId) ||
      !onModelProviderSelect ||
      restoredProviderRequests.current.has(effectiveModelId)
    )
      return;
    restoredProviderRequests.current.add(effectiveModelId);
    onModelProviderSelect(personalProviderId);
  }, [
    effectiveModelId,
    models,
    personalProviderId,
    personalProviderAvailable,
    selectedModelOption,
    onModelProviderSelect
  ]);
  const selectedModel =
    effectiveModelOption?.label ??
    selectedModelOption?.label ??
    (modelExpired
      ? interfaceCopy('模型')
      : modelId === 'auto'
        ? interfaceCopy(permissionStatus === 'remote' ? '设备默认' : '模型')
        : (personalModelReference?.[2] ?? modelId));
  const automaticModelSelected = Boolean(
    automaticModelMode && !modelReadOnly && modelId === 'auto'
  );
  const automaticModelDescription = interfaceCopy(
    automaticModelMode === 'observe'
      ? '记录建议，实际使用默认模型。'
      : '按路由策略为新任务选择模型。'
  );
  const triggerModelName = automaticModelSelected ? interfaceCopy('自动') : selectedModel;
  const selectedModelSource = models.find(
    (model) => (model.modelCatalogId || model.modelId) === effectiveModelId
  );
  const selectedModelCapabilities = modelOptions.find(
    (option) => option.value === effectiveModelId
  )?.capabilities;
  const {
    controls: parameterControls,
    values: parameterValues,
    inherited
  } = composerModelParameters(
    (automaticModelSelected && automaticModelMode === 'auto') ||
      (!onModelParameterChange &&
        (selectedModelSource?.sessionParameterProfile || (!onThinkingChange && !onSpeedChange)))
      ? undefined
      : selectedModelSource,
    { thinkingEffort: thinking, speedPreference: speed, modelParameters }
  );
  const reasoningControl = parameterControls.find(
    (control) =>
      control.id === 'reasoning.effort' &&
      control.widget === 'select' &&
      Boolean(control.options?.length)
  );
  const activeParameter = parameterControls.find((control) => control.id === activeParameterId);

  const parameterDefaults = sessionParameterDefaults({ controls: parameterControls });

  function defaultSummary(control: ModelParameterControl) {
    const level = control.options?.find(
      (option) => option.value === parameterDefaults[control.id]
    )?.label;
    return level ? `${interfaceCopy('默认')}（${level}）` : undefined;
  }

  function parameterSummary(control: ModelParameterControl) {
    const current = parameterValues[control.id];
    if (typeof current === 'boolean') return interfaceCopy(current ? '开启' : '关闭');
    return (
      control.options?.find((option) => option.value === current)?.label ??
      (current === undefined ? undefined : String(current))
    );
  }

  function selectParameter(control: ModelParameterControl, value: ModelParameterValue | undefined) {
    onModelParameterChange?.(control.id, value);
    if (inherited) return;
    if (
      control.id === 'reasoning.effort' &&
      (value === 'low' || value === 'medium' || value === 'standard' || value === 'high')
    ) {
      onThinkingChange?.(value === 'medium' ? 'standard' : value);
    }
    if (
      control.id === 'execution.speed' &&
      (value === 'fast' || value === 'balanced' || value === 'stable')
    ) {
      onSpeedChange?.(value);
    }
  }
  const primaryParameterControl = modelReadOnly ? undefined : parameterControls[0];
  const primaryParameterSummary = primaryParameterControl
    ? parameterSummary(primaryParameterControl)
    : undefined;
  const activeModelProvider =
    modelProviders.find((provider) => provider.key === modelProviderKey) ??
    modelProviders.find((provider) => provider.key === effectiveModelOption?.providerKey) ??
    modelProviders[0];
  const normalizedModelSearch = modelSearch.trim().toLocaleLowerCase();
  const { providerGroups, providerDetails } = useMemo(() => {
    const providerGroups = new Map<string, AgentInputComposerModelProvider[]>();
    const configurations = new Map<string, string[]>();
    const providerDetails = new Map<string, { scope: string; label?: string }>();
    for (const provider of modelProviders) {
      const scope =
        provider.modelOrigin === 'cloud-enterprise'
          ? interfaceCopy('企业')
          : provider.personal ||
              provider.modelOrigin === 'local-personal' ||
              provider.modelOrigin === 'cloud-personal'
            ? interfaceCopy('个人')
            : '';
      const label = provider.alias?.trim();
      const configurationKey = JSON.stringify([provider.name, scope, label || provider.name]);
      const siblings = configurations.get(configurationKey) ?? [];
      siblings.push(provider.key);
      configurations.set(configurationKey, siblings);
      const providers = providerGroups.get(provider.name) ?? [];
      providers.push(provider);
      providerGroups.set(provider.name, providers);
      providerDetails.set(provider.key, { scope, label });
    }
    for (const siblings of configurations.values()) {
      if (siblings.length < 2) continue;
      siblings.sort();
      siblings.forEach((key, index) => {
        const details = providerDetails.get(key);
        if (!details) return;
        const configuration = interfaceCopy('供应商配置 {{v0}}', { v0: index + 1 });
        details.label = [details.label, configuration].filter(Boolean).join(' · ');
      });
    }
    return { providerGroups, providerDetails };
  }, [modelProviders, interfaceLanguage]);
  const providerDetail = (key: string) => {
    const details = providerDetails.get(key);
    return [details?.scope, details?.label].filter(Boolean).join(' · ');
  };
  const providerDisplayName = (provider: AgentInputComposerModelProvider) =>
    provider.alias?.trim() || provider.name;
  const searchGroups = normalizedModelSearch
    ? modelProviders.flatMap((provider) => {
        const aliasMatches = provider.alias
          ?.trim()
          .toLocaleLowerCase()
          .includes(normalizedModelSearch);
        const matches = aliasMatches
          ? provider.models
          : provider.models.filter((option) => option.searchText.includes(normalizedModelSearch));
        const needsLoad = Boolean(aliasMatches && provider.personal && !provider.modelsLoaded);
        return matches.length || needsLoad ? [{ provider, matches, needsLoad }] : [];
      })
    : [];
  const providerModels = activeModelProvider?.models ?? [];
  const currentProviderModel = providerModels.find(
    (option) => option.value === effectiveModelOption?.value
  );
  const orderedProviderModels = currentProviderModel
    ? [currentProviderModel, ...providerModels.filter((option) => option !== currentProviderModel)]
    : providerModels;

  const detectedComposerTrigger =
    enabled.extensions && !plusMenuOpen
      ? findComposerTrigger(value, caretRef.current || value.length, commands, folderMentions)
      : undefined;
  const selectedCapabilities = capabilities.flatMap((group) => {
    const chips = new Map<
      string,
      {
        group: AgentInputComposerCapabilityGroup;
        item: AgentInputComposerCapabilityItem;
        members: AgentInputComposerCapabilityItem[];
      }
    >();
    for (const item of group.items.filter((entry) => entry.selected)) {
      const key = item.selectionGroup ? `group:${item.selectionGroup.id}` : `item:${item.id}`;
      const existing = chips.get(key);
      if (existing) {
        existing.members.push(item);
        existing.item.description = existing.members.map((member) => member.name).join('、');
        existing.item.warning ||= item.warning;
      } else {
        chips.set(key, {
          group,
          members: [item],
          item: item.selectionGroup
            ? { ...item, id: key, name: item.selectionGroup.name, description: item.name }
            : item
        });
      }
    }
    return [...chips.values()];
  });
  const inlineSkills = selectedCapabilities.filter(({ group }) => group.id === 'skill');
  const chromeCapabilities = selectedCapabilities.filter(({ group }) => group.id !== 'skill');
  const skillTokens = inlineSkills.map(({ item }) => composerSkillToken(item.name));
  const agentTokens = selectedParticipants.map((item) => composerAgentToken(item.name));
  const inlineTokens = [...skillTokens, ...agentTokens];
  const insideSelectedTag =
    detectedComposerTrigger &&
    inlineTokens.some(
      (token) =>
        value.startsWith(token, detectedComposerTrigger.start) &&
        detectedComposerTrigger.end <= detectedComposerTrigger.start + token.length
    );
  const composerTrigger =
    detectedComposerTrigger?.kind === 'plus' || insideSelectedTag
      ? undefined
      : detectedComposerTrigger;
  const composerPaletteKind = plusMenuOpen && enabled.extensions ? 'plus' : composerTrigger?.kind;
  useCommandCatalogDemand(
    permissionStatus !== 'remote' &&
      (composerPaletteKind === 'slash' ||
        (composerPaletteKind === 'plus' && !mobile) ||
        value.trimStart().startsWith('/'))
  );
  useEffect(() => {
    onCatalogViewChange?.(composerPaletteKind);
    return () => onCatalogViewChange?.(undefined);
  }, [composerPaletteKind, onCatalogViewChange]);
  useEffect(() => {
    onModelMenuChange?.(modelMenuOpen);
    return () => onModelMenuChange?.(false);
  }, [modelMenuOpen, onModelMenuChange]);
  const normalizedTriggerQuery = composerTrigger?.query.trim().toLocaleLowerCase() ?? '';
  const folderPalette = composerPaletteKind === 'mention' && folderMentions.length > 0;
  const folderOptions = folderPalette
    ? folderMentions.filter((path) => matchesComposerQuery(normalizedTriggerQuery, path))
    : [];
  const pluginPalette = pluginControl?.palette;
  // `$` only picks skills, so the plugin operations stay with `@` and `/`.
  const showsPluginPalette = composerPaletteKind === 'mention' || composerPaletteKind === 'slash';
  const pluginPaletteRef = useRef(pluginPalette);
  pluginPaletteRef.current = pluginPalette;
  const browsingPlugins = Boolean(showsPluginPalette && pluginPalette);
  useEffect(() => {
    const onBrowse = pluginPaletteRef.current?.onBrowse;
    onBrowse?.(browsingPlugins);
    return () => onBrowse?.(false);
  }, [browsingPlugins]);
  useEffect(() => {
    if (!plusMenuOpen) setCascadeFolder(null);
  }, [plusMenuOpen]);
  const pluginOptions = (
    !showsPluginPalette
      ? []
      : composerPaletteKind === 'mention'
        ? (pluginPalette?.plugins ?? [])
        : (pluginPalette?.operations ?? [])
  ).filter((option) =>
    matchesComposerQuery(normalizedTriggerQuery, option.name, option.description, option.searchText)
  );
  const showPluginSection =
    browsingPlugins &&
    pluginPalette !== undefined &&
    (!folderPalette || pluginPalette.loading || !!pluginPalette.error || pluginOptions.length > 0);
  const shortcutPanelOpen =
    composerPaletteKind === 'plus' ||
    composerPaletteKind === 'slash' ||
    composerPaletteKind === 'skill';
  // Desktop and Web `+` is an Add menu: attachments first, then titled groups. Touch keeps its sheet.
  const addMenu = composerPaletteKind === 'plus' && !mobile;
  const mobilePanel = mobileHome && composerPaletteKind === 'plus';
  // `+` 面板的插件文件夹是第三条懒加载通道：hover 意图或键盘展开时才请求目录，
  // 与 `@`/`/` 的 browsingPlugins 互不影响（四类面板共享一个容器）。
  const pluginsFolderOpen = addMenu && cascadeFolder === 'plugins';
  useEffect(() => {
    if (!pluginsFolderOpen) return;
    const onBrowse = pluginPaletteRef.current?.onBrowse;
    onBrowse?.(true);
    return () => onBrowse?.(false);
  }, [pluginsFolderOpen]);
  useComposerOverlayPosition(
    paletteRef,
    Boolean(composerPaletteKind) && !mobilePanel,
    mobile ? composerInputRef : undefined,
    plusMenuOpen ? 'start' : 'stretch'
  );
  const showCommands =
    (composerPaletteKind === 'plus' && !mobile) || composerPaletteKind === 'slash';
  const mentionSuggestions =
    enabled.agents && (showCommands || composerPaletteKind === 'mention')
      ? agents.filter((agent) =>
          matchesComposerQuery(
            normalizedTriggerQuery,
            agent.name,
            agent.description,
            ...(agent.aliases ?? [])
          )
        )
      : [];
  // Restored/pasted leading mentions must carry a real catalog identity too.
  // Prefer the longest complete name; duplicate names require an explicit pick.
  const leadingMention =
    enabled.agents && /^\s*@/u.test(value) ? value.trimStart().toLocaleLowerCase() : undefined;
  const choosingLeadingFolder =
    folderOptions.length > 0 && composerTrigger?.start === value.search(/\S/u);
  const leadingMatches = leadingMention
    ? agents.flatMap((agent) => {
        const lengths = [agent.name, ...(agent.aliases ?? [])]
          .filter((name) => {
            const token = composerAgentToken(name).toLocaleLowerCase();
            return (
              leadingMention.startsWith(token) && composerTokenIndex(leadingMention, token) === 0
            );
          })
          .map((name) => name.trim().length);
        return lengths.length ? [{ agent, length: Math.max(...lengths) }] : [];
      })
    : [];
  const longestMention = Math.max(0, ...leadingMatches.map((match) => match.length));
  const leadingMentionAgents = leadingMatches
    .filter((match) => match.length === longestMention)
    .map((match) => match.agent);
  const unresolvedAgentMention = Boolean(
    onSelectedParticipantsChange &&
    leadingMentionAgents.length &&
    !leadingMentionAgents.some((agent) =>
      selectedParticipants.some((item) => item.kind === 'agent' && sameAgentSelection(item, agent))
    )
  );
  const loadingAgentMention = Boolean(
    enabled.agents &&
    agentsLoading &&
    onSelectedParticipantsChange &&
    !selectedParticipants.length &&
    /^@\S/u.test(value.trimStart())
  );
  useEffect(() => {
    if (
      agentsLoading ||
      choosingLeadingFolder ||
      !unresolvedAgentMention ||
      leadingMentionAgents.length !== 1 ||
      selectedParticipants.length
    )
      return;
    const agent = leadingMentionAgents[0]!;
    if (agent.disabled) return;
    onSelectedParticipantsChange?.([...selectedParticipants, agentParticipant(agent)]);
  }, [
    agentsLoading,
    choosingLeadingFolder,
    unresolvedAgentMention,
    leadingMentionAgents,
    onSelectedParticipantsChange,
    selectedParticipants
  ]);
  const fileOptionVisible =
    showCommands &&
    enabled.files &&
    Boolean(onFilesSelected) &&
    matchesComposerQuery(
      normalizedTriggerQuery,
      interfaceCopy('文件'),
      interfaceCopy('文件夹'),
      interfaceCopy('上传'),
      interfaceCopy('附件'),
      'file'
    );
  const pluginCapability = capabilities.find(
    (group) => group.id === pluginControl?.capabilityGroupId
  );
  const menuActions = showCommands ? [...extensionActions] : [];
  if (
    composerPaletteKind === 'slash' &&
    !mobile &&
    actionLayout === 'single' &&
    pluginControl &&
    !pluginCapability &&
    pluginControl.onOpen
  ) {
    menuActions.push({
      id: 'session-plugins',
      label: pluginControl.label ?? interfaceCopy('插件'),
      description: interfaceCopy('已选择 {{v0}} 项', { v0: pluginControl.count }),
      icon: spectrumIcons.plugin,
      disabled: inputDisabled || pluginControl.disabled,
      onSelect: pluginControl.onOpen
    });
  }
  const visibleExtensionActions = menuActions.filter((action) =>
    matchesComposerQuery(normalizedTriggerQuery, action.label, action.description)
  );
  const orchestrationModeSuggestions = (
    !showCommands || runtimeModes || !enabled.runtimeModes ? [] : collaborationModeOptions
  ).filter((option) =>
    matchesComposerQuery(
      normalizedTriggerQuery,
      interfaceCopy('模式'),
      interfaceCopy('执行机制'),
      collaborationModeLabels[option],
      collaborationModeDescriptions[option]
    )
  );
  const skillCommandSuggestions =
    shortcutPanelOpen && enabled.quickCommands
      ? composerQuickCommands.filter((command) =>
          matchesComposerQuery(
            normalizedTriggerQuery,
            command.name,
            command.description,
            interfaceCopy('技能')
          )
        )
      : [];
  const commandSuggestions = (showCommands ? commands : []).filter((command) =>
    matchesComposerQuery(
      normalizedTriggerQuery,
      command.id,
      command.command,
      command.searchText,
      command.name,
      command.description,
      interfaceCopy('指令')
    )
  );
  const inlineSelectionKey = JSON.stringify([
    inlineSkills.map(({ item }) => [item.id, item.name]),
    selectedParticipants.map((item) => [item.kind, item.id, item.name])
  ]);
  const pendingSkillInsertions = useRef(
    new Map<
      string,
      {
        value: string;
        caret: number;
        trigger: ReturnType<typeof findComposerTrigger>;
      }
    >()
  );
  const previousInlineTokens = useRef<string[]>([]);
  useEffect(() => {
    let next = value;
    for (const token of previousInlineTokens.current) {
      if (!inlineTokens.includes(token)) next = removeComposerToken(next, token);
    }
    const missing = inlineTokens.filter((token) => composerTokenIndex(next, token) < 0);
    let caret = caretRef.current;
    for (const token of missing) {
      const pending = pendingSkillInsertions.current.get(token);
      const unchanged = pending?.value === value;
      let insertionCaret = unchanged ? pending.caret : caret;
      let trigger = unchanged ? pending.trigger : undefined;
      // An asynchronous selection must never split another selected inline tag.
      for (const existing of inlineTokens) {
        const start = composerTokenIndex(next, existing);
        if (start >= 0 && insertionCaret > start && insertionCaret < start + existing.length) {
          insertionCaret = start + existing.length;
          trigger = undefined;
        }
      }
      const inserted = insertComposerToken(next, insertionCaret, token, trigger);
      next = inserted.value;
      caret = inserted.caret;
      if (pending) {
        pendingSkillInsertions.current.delete(token);
        setPlusMenuOpen(false);
        focusComposerAt(next, caret);
      }
    }
    if (missing.length) caretRef.current = caret;
    previousInlineTokens.current = inlineTokens;
    if (next !== value) onValueChange(next);
    // External drafts and prefills must retain selected tags. Text edits remove
    // their selection in onValueChange before this reconciliation runs.
  }, [inlineSelectionKey, value]);
  const capabilitiesRef = useRef(capabilities);
  capabilitiesRef.current = capabilities;
  const browsingCapabilities =
    composerPaletteKind === 'slash' ||
    composerPaletteKind === 'plus' ||
    composerPaletteKind === 'skill';
  useEffect(() => {
    if (browsingCapabilities)
      for (const group of capabilitiesRef.current) {
        if (composerPaletteKind !== 'skill' || group.id === 'skill') group.onOpen?.();
      }
  }, [browsingCapabilities, composerPaletteKind]);

  function pickCapability(
    group: AgentInputComposerCapabilityGroup,
    item: AgentInputComposerCapabilityItem,
    closePalette: boolean
  ) {
    if (!capabilityPickable(group, item)) return;
    if (group.id === 'skill' && !item.selected) {
      const token = composerSkillToken(item.name);
      const live = composerInputRef.current?.selectionStart;
      const caret = typeof live === 'number' ? live : caretRef.current || value.length;
      pendingSkillInsertions.current.set(token, {
        value,
        caret,
        trigger: plusMenuOpen
          ? undefined
          : findComposerTrigger(value, caretRef.current || caret || value.length, commands)
      });
      if (pendingSkillInsertions.current.size > 8)
        pendingSkillInsertions.current.delete(pendingSkillInsertions.current.keys().next().value!);
    }
    group.onToggle(item, !item.selected);
    if (group.id === 'skill') {
      if (item.selected) onValueChange(removeComposerToken(value, composerSkillToken(item.name)));
    } else if (closePalette) dismissComposerTrigger();
  }

  /** Enter inside an open palette picks its first match, as typing a name implies. */
  function selectFirstPaletteMatch() {
    if (!normalizedTriggerQuery && !folderOptions.length) return;
    if (composerPaletteKind === 'mention') {
      paletteRef.current
        ?.querySelector<HTMLButtonElement>('button[role="option"]:not(:disabled)')
        ?.click();
      return;
    }
    if (composerPaletteKind !== 'slash' && composerPaletteKind !== 'skill') return;
    paletteRef.current
      ?.querySelector<HTMLButtonElement>('button[role="option"]:not(:disabled)')
      ?.click();
  }

  function rememberComposerCaret() {
    const input = composerInputRef.current;
    if (!input) return;
    caretRef.current = input.selectionStart ?? value.length;
  }

  function focusComposerAt(nextValue: string, caret: number) {
    caretRef.current = caret;
    window.setTimeout(() => {
      const input = composerInputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(caret, caret);
      caretRef.current = caret;
    }, 0);
  }

  function applyComposerToken(token: string) {
    const live = composerInputRef.current?.selectionStart;
    const caret = typeof live === 'number' ? live : caretRef.current || value.length;
    const trigger = plusMenuOpen
      ? undefined
      : findComposerTrigger(
          value,
          caretRef.current || caret || value.length,
          commands,
          folderMentions
        );
    const next = insertComposerToken(value, caret, token, trigger);
    caretRef.current = next.caret;
    onValueChange(next.value);
    setPlusMenuOpen(false);
    focusComposerAt(next.value, next.caret);
  }

  const dismissComposerTrigger = useCallback(() => {
    if (plusMenuOpen) {
      setPlusMenuOpen(false);
      return;
    }
    if (!composerTrigger) return;
    const nextValue = `${value.slice(0, composerTrigger.start)}${value.slice(composerTrigger.end)}`;
    caretRef.current = composerTrigger.start;
    onValueChange(nextValue);
    window.setTimeout(() => {
      const input = composerInputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(composerTrigger.start, composerTrigger.start);
      caretRef.current = composerTrigger.start;
    }, 0);
  }, [composerInputRef, composerTrigger, onValueChange, value, plusMenuOpen]);

  useEffect(() => {
    if (!composerPaletteKind) return;
    function onPointerDown(event: globalThis.PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (paletteRef.current?.contains(target)) return;
      if (mobilePanel && target instanceof Element && target.closest('.agent-home-composer'))
        return;
      if (!plusMenuOpen && composerInputRef.current?.contains(target)) return;
      if (plusTriggerRef.current?.contains(target)) return;
      dismissComposerTrigger();
    }
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (
        (plusMenuOpen ||
          (folderPalette && event.target === composerInputRef.current && !event.isComposing)) &&
        event.key === 'ArrowDown' &&
        !paletteRef.current?.contains(document.activeElement)
      ) {
        event.preventDefault();
        paletteRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
        return;
      }
      if (event.key !== 'Escape') return;
      event.preventDefault();
      dismissComposerTrigger();
      if (plusMenuOpen && document.activeElement !== composerInputRef.current)
        plusTriggerRef.current?.focus();
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [
    composerInputRef,
    composerPaletteKind,
    folderPalette,
    mobilePanel,
    plusMenuOpen,
    dismissComposerTrigger
  ]);

  useEffect(() => {
    if (plusMenuOpen && (mobilePanel || document.activeElement !== composerInputRef.current)) {
      const panel = paletteRef.current;
      const first = panel?.querySelector<HTMLButtonElement>('button:not(:disabled)');
      (first ?? panel)?.focus({ preventScroll: true });
    }
  }, [plusMenuOpen, mobilePanel, composerInputRef]);

  function activatePlusTrigger() {
    if (plusMenuOpen) {
      setPlusMenuOpen(false);
      return;
    }
    rememberComposerCaret();
    setPlusMenuOpen(true);
  }

  function handleAttachmentSelect() {
    dismissComposerTrigger();
    replaceFileId.current = null;
    if (onSelectFiles) onSelectFiles();
    else fileInputRef.current?.click();
  }

  function replaceAttachment(localId: string) {
    if (onSelectFiles) {
      onSelectFiles(() => onAttachmentRemove?.(localId));
    } else {
      replaceFileId.current = localId;
      fileInputRef.current?.click();
    }
  }

  const mediaDisabled = inputDisabled || attachmentPickerBusy;
  const [shareConfirmation, setShareConfirmation] = useState<string>();
  const receiveShare = incomingShare
    ? () => {
        dismissComposerTrigger();
        if (incomingShare.remote) setShareConfirmation(incomingShare.draft);
        else incomingShare.receive();
      }
    : undefined;
  useEffect(() => {
    if (shareConfirmation && (shareConfirmation !== incomingShare?.draft || mediaDisabled))
      setShareConfirmation(undefined);
  }, [incomingShare?.draft, mediaDisabled, shareConfirmation]);
  const needsMobileActions = mobileHome || (mobile && plusMenuOpen);
  const attachmentActions: MobileComposerMenuAction[] = [];
  if (needsMobileActions && enabled.files && onFilesSelected) {
    const addSource = (
      id: string,
      label: string,
      icon: LucideIcon,
      start: (() => void) | undefined,
      artwork?: MobileComposerMenuAction['artwork']
    ) => {
      if (!start) return;
      attachmentActions.push({
        id,
        label: interfaceCopy(label),
        icon,
        ...(artwork ? { artwork } : {}),
        source: ![
          'capture-scan',
          'receive-share',
          'export-attachments',
          'share-attachments'
        ].includes(id),
        disabled: mediaDisabled,
        onSelect: () => {
          dismissComposerTrigger();
          start();
        }
      });
    };
    addSource(
      'camera',
      '相机',
      Camera,
      nativeCapture ? nativeCapture.photo : () => cameraInputRef.current?.click(),
      'mobile'
    );
    addSource(
      'photos',
      '照片',
      ImageIcon,
      onSelectPhotos ?? (nativeCapture ? undefined : () => photoInputRef.current?.click()),
      'file-image'
    );
    addSource(
      'files',
      '文件',
      Paperclip,
      nativeCapture && !onSelectFiles ? undefined : handleAttachmentSelect,
      'folder'
    );
    addSource('capture-video', '录像', Video, nativeCapture?.video);
    addSource('capture-audio', '录音', Mic, nativeCapture?.audio);
    addSource('capture-screen', '录屏', Monitor, nativeCapture?.screen);
    addSource('capture-scan', '扫描为 PDF', ScanLine, nativeCapture?.scan);
    addSource('receive-share', '接收系统分享', Inbox, receiveShare);
    addSource(
      'export-attachments',
      interfaceCopy('导出本轮附件（{{count}}）', { count: attachments.length }),
      Download,
      onExportAttachments
    );
    addSource(
      'share-attachments',
      interfaceCopy('分享本轮附件（{{count}}）', { count: attachments.length }),
      Share2,
      onShareAttachments
    );
  }
  const mobileAddActions: MobileComposerMenuAction[] = [
    ...attachmentActions,
    ...(needsMobileActions ? extensionActions : []).map((action) => ({
      ...action,
      disabled: inputDisabled || action.disabled,
      onSelect: () => {
        dismissComposerTrigger();
        action.onSelect();
      }
    })),
    ...(needsMobileActions && taskMode
      ? [
          ...(['ask', 'plan'] as const).map((mode) => {
            const selected = taskMode.value === mode && !taskMode.goal?.active;
            const reason = taskMode.disabledReason || taskMode.unavailableModes?.[mode];
            return {
              id: mode,
              artwork: mode === 'ask' ? ('chat' as const) : ('template' as const),
              label: interfaceCopy(mode === 'ask' ? '问答模式' : '方案模式'),
              icon: mode === 'ask' ? MessageSquare : ListTodo,
              selected,
              disabled: inputDisabled || Boolean(reason),
              reason,
              onSelect: () => {
                taskMode.onChange(selected ? 'execute' : mode);
                dismissComposerTrigger();
                composerInputRef.current?.focus({ preventScroll: true });
              }
            };
          }),
          {
            id: 'goal',
            artwork: 'task' as const,
            label: interfaceCopy('设定目标'),
            icon: Target,
            selected: Boolean(taskMode.goal?.active),
            disabled:
              inputDisabled ||
              !taskMode.goal ||
              Boolean(taskMode.disabledReason || taskMode.goal.disabledReason),
            reason:
              taskMode.disabledReason ||
              taskMode.goal?.disabledReason ||
              (!taskMode.goal ? interfaceCopy('当前会话暂不支持') : undefined),
            onSelect: () => {
              dismissComposerTrigger();
              if (taskMode.goal?.active) taskMode.onChange('execute');
              else taskMode.goal?.onSelect();
            }
          }
        ]
      : [])
  ];
  const attachmentOptions = fileOptionVisible ? (
    <>
      {receiveShare && (
        <ComposerPaletteOption
          icon={Inbox}
          name={interfaceCopy('接收系统分享')}
          description=""
          disabled={mediaDisabled}
          onSelect={receiveShare}
        />
      )}
      {onSelectPhotos ? (
        <ComposerPaletteOption
          icon={FileImage}
          name={interfaceCopy('照片')}
          description=""
          disabled={mediaDisabled}
          onSelect={() => {
            dismissComposerTrigger();
            onSelectPhotos();
          }}
        />
      ) : null}
      <ComposerPaletteOption
        icon={Paperclip}
        name={interfaceCopy('附件')}
        description={interfaceCopy('添加本轮消息所需的文件、图片或文档')}
        onSelect={handleAttachmentSelect}
      />
    </>
  ) : null;
  const extensionOptions = visibleExtensionActions.map((action) => (
    <ComposerPaletteOption
      key={action.id}
      icon={action.icon}
      name={action.label}
      description={action.description}
      disabled={action.disabled}
      onSelect={() => {
        dismissComposerTrigger();
        action.onSelect();
      }}
    />
  ));
  const capabilitySection = (group: AgentInputComposerCapabilityGroup) => {
    // Restored skills still count toward the limit and can be removed from the draft.
    const matches = group.items.filter(
      (item) =>
        (group.id !== 'skill' || item.userInvocable !== false) &&
        matchesComposerQuery(normalizedTriggerQuery, item.name, item.description, item.group)
    );
    const showStatus = !group.items.length || group.loading || group.error || group.disabledReason;
    if (!matches.length && (normalizedTriggerQuery || !showStatus)) return null;
    return (
      <section key={group.id} aria-label={group.label}>
        <h3>{group.label}</h3>
        <ComposerCapabilityList
          group={group}
          matches={matches}
          onPick={(item) => pickCapability(group, item, true)}
        />
      </section>
    );
  };
  const quickSkillSection = skillCommandSuggestions.length ? (
    <section key="quick-skills" aria-label={interfaceCopy('技能')}>
      <h3>{interfaceCopy('技能')}</h3>
      <div className="agent-home-palette-options compact">
        {skillCommandSuggestions.map((command) => (
          <ComposerPaletteOption
            key={command.id}
            icon={spectrumIcons.skill}
            name={`/${command.name}`}
            description={command.description}
            onSelect={() => selectQuickCommand(command)}
          />
        ))}
      </div>
    </section>
  ) : null;
  // `$` names one skill on its own, so it leaves out what only serves a plugin or a person cannot invoke.
  const skillGroups = (composerPaletteKind === 'skill' ? capabilities : [])
    .filter((group) => group.id === 'skill')
    .flatMap((group) => {
      const items = group.items.filter((item) => item.userInvocable !== false);
      return items.length ||
        !group.items.length ||
        group.loading ||
        group.error ||
        group.disabledReason
        ? [{ ...group, items }]
        : [];
    });
  const skillSections = [...skillGroups.map(capabilitySection), quickSkillSection].filter(
    (section) => section !== null
  );
  // `+` 技能文件夹用未过滤的技能组：userInvocable:false 的插件内技能仍可勾选，
  // 只在 `$` 独立面板里被 skillGroups 过滤。
  const skillCapabilityGroups = capabilities.filter((group) => group.id === 'skill');
  // `+` 面板级联文件夹（仅 addMenu 分支消费）：插件/技能/指令/智能体各占一行，
  // 子项浮层复用各面板现成的行结构与状态文案。mention/slash/skill 面板不受影响。
  const cascadeBaseId = useId();
  const cascadeFolders: ComposerCascadeFolder[] = !addMenu
    ? []
    : [
        ...(pluginPalette
          ? [
              {
                id: 'plugins' as const,
                icon: AppWindow,
                label: interfaceCopy('插件'),
                count: pluginPalette.loading ? undefined : pluginPalette.plugins.length,
                error: Boolean(pluginPalette.error),
                disabled: pluginControl?.disabled,
                content: (
                  <>
                    {pluginPalette.loading ? (
                      <ContentState
                        busy
                        title={interfaceCopy('正在读取插件…')}
                        className="agent-home-palette-empty"
                      />
                    ) : pluginPalette.error ? (
                      <StatusNotice as="div" tone="error" role="alert">
                        <p className="agent-home-palette-empty">{pluginPalette.error}</p>
                        <ComposerPaletteOption
                          icon={RotateCcw}
                          name={interfaceCopy('重试读取插件')}
                          description=""
                          onSelect={pluginPalette.onRetry}
                        />
                      </StatusNotice>
                    ) : pluginPalette.plugins.length ? (
                      <div className="agent-home-palette-options">
                        {pluginPalette.plugins.map((option) => (
                          <ComposerPaletteOption
                            key={option.id}
                            icon={AppWindow}
                            name={option.name}
                            description={option.description}
                            selected={option.selected}
                            checkable
                            disabled={inputDisabled || pluginControl?.disabled || option.disabled}
                            onSelect={() => {
                              option.onSelect();
                              dismissComposerTrigger();
                            }}
                          />
                        ))}
                      </div>
                    ) : (
                      <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
                        {interfaceCopy('暂无可用插件，请在插件目录安装并连接。')}
                      </StatusNotice>
                    )}
                  </>
                )
              }
            ]
          : []),
        ...(skillCapabilityGroups.length
          ? [
              {
                id: 'skills' as const,
                icon: spectrumIcons.skill,
                label: interfaceCopy('技能'),
                count: skillCapabilityGroups.some((group) => group.loading)
                  ? undefined
                  : skillCapabilityGroups.reduce((total, group) => total + group.items.length, 0),
                error: skillCapabilityGroups.some((group) => Boolean(group.error)),
                content: (
                  <>
                    {skillCapabilityGroups.map((group) => (
                      <ComposerCapabilityList
                        key={group.id}
                        group={group}
                        onPick={(item) => pickCapability(group, item, true)}
                      />
                    ))}
                  </>
                )
              }
            ]
          : []),
        {
          id: 'commands' as const,
          icon: TerminalSquare,
          label: interfaceCopy('指令'),
          count: commandSuggestions.length,
          content: commandSuggestions.length ? (
            <div className="agent-home-palette-options">
              {commandSuggestions.map((command) => (
                <ComposerPaletteOption
                  key={command.id}
                  icon={command.icon ?? TerminalSquare}
                  mark={
                    command.packageIcon && (
                      <CapabilityCatalogMark
                        category="plugins"
                        src={command.packageIcon}
                        size={20}
                      />
                    )
                  }
                  selected={command.selected}
                  checkable={command.selected !== undefined}
                  name={command.pending ? command.pendingName || command.name : command.name}
                  description={composerHostCommandDescription(command)}
                  disabled={command.disabled || command.pending}
                  onSelect={() => selectComposerCommand(command)}
                />
              ))}
            </div>
          ) : (
            <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
              {interfaceCopy('暂无可用指令')}
            </StatusNotice>
          )
        },
        ...(enabled.agents
          ? [
              {
                id: 'agents' as const,
                icon: Bot,
                label: interfaceCopy('智能体'),
                count: agentsLoading ? undefined : mentionSuggestions.length,
                content: agentsLoading ? (
                  <ContentState
                    busy
                    title={interfaceCopy('正在加载…')}
                    className="agent-home-palette-empty"
                  />
                ) : mentionSuggestions.length ? (
                  <div className="agent-home-palette-options">
                    {mentionSuggestions.map((agent) => (
                      <ComposerAgentOption
                        key={agent.installationId ?? agent.id}
                        agent={agent}
                        selected={selectedParticipants.some(
                          (item) => item.kind === 'agent' && sameAgentSelection(item, agent)
                        )}
                        onSelect={() => selectMention(agent)}
                      />
                    ))}
                  </div>
                ) : (
                  <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
                    {interfaceCopy('暂无可用的智能体')}
                  </StatusNotice>
                )
              }
            ]
          : [])
      ];

  // addMenu 与 slash/skill 面板共用的候选尾段：能力分组、执行机制与快捷指令；
  // 智能体仅 slash/skill 面板平铺（addMenu 走「智能体」级联文件夹）。
  const paletteTail = (
    <>
      {enabled.agents &&
      !addMenu &&
      (!pluginPalette || !normalizedTriggerQuery || mentionSuggestions.length > 0) ? (
        <section aria-label={interfaceCopy('智能体')}>
          <h3>{interfaceCopy('智能体')}</h3>
          {agentsLoading ? (
            <ContentState
              busy
              title={interfaceCopy('正在加载…')}
              className="agent-home-palette-empty"
            />
          ) : agents.length === 0 ? (
            <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
              {interfaceCopy('暂无可用的智能体')}
            </StatusNotice>
          ) : mentionSuggestions.length === 0 ? (
            <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
              {interfaceCopy('没有匹配的智能体')}
            </StatusNotice>
          ) : (
            <div className="agent-home-palette-options compact">
              {mentionSuggestions.map((agent) => (
                <ComposerAgentOption
                  key={agent.installationId ?? agent.id}
                  agent={agent}
                  selected={selectedParticipants.some(
                    (item) => item.kind === 'agent' && sameAgentSelection(item, agent)
                  )}
                  onSelect={() => selectMention(agent)}
                />
              ))}
            </div>
          )}
        </section>
      ) : null}
      {(addMenu ? capabilities.filter((group) => group.id !== 'skill') : capabilities).map(
        capabilitySection
      )}
      {enabled.runtimeModes && runtimeModes ? (
        <section aria-label={interfaceCopy('执行机制')}>
          <RuntimeModeMenu
            control={runtimeModes}
            query={normalizedTriggerQuery}
            onClose={closeRuntimeModeMenu}
          />
        </section>
      ) : null}
      {orchestrationModeSuggestions.length ? (
        <section aria-label={interfaceCopy('执行机制')}>
          <h3>{interfaceCopy('执行机制')}</h3>
          <div className="agent-home-palette-options compact">
            {orchestrationModeSuggestions.map((option) => {
              const CollaborationModeIcon = collaborationModeIcons[option];
              return (
                <ComposerPaletteOption
                  key={option}
                  icon={CollaborationModeIcon}
                  name={collaborationModeLabels[option]}
                  description={collaborationModeDescriptions[option]}
                  selected={collaborationMode === option}
                  onSelect={() => selectCollaborationMode(option)}
                />
              );
            })}
          </div>
        </section>
      ) : null}
      {quickSkillSection}
    </>
  );

  const capabilitySections = capabilities
    .filter((group) => showCommands || (composerPaletteKind === 'skill' && group.id === 'skill'))
    .map(capabilitySection)
    .filter((section) => section !== null);
  const showAgentSection =
    enabled.agents && (!normalizedTriggerQuery || agentsLoading || mentionSuggestions.length > 0);
  const noCommandMatches =
    composerPaletteKind === 'slash' &&
    normalizedTriggerQuery &&
    !visibleExtensionActions.length &&
    !fileOptionVisible &&
    !commandSuggestions.length &&
    !showAgentSection &&
    !capabilitySections.length &&
    !(enabled.runtimeModes && runtimeModes) &&
    !orchestrationModeSuggestions.length &&
    !quickSkillSection;

  function acceptComposerFiles(files: File[]) {
    if (!enabled.files || !onFilesSelected || files.length === 0) return;
    void Promise.resolve(onFilesSelected(files));
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLElement>) {
    if (event.target instanceof HTMLInputElement && event.target.type === 'search') return;
    if (!enabled.files || !onFilesSelected) return;
    const files = filesFromClipboard(
      event.clipboardData,
      attachments.map((item) => item.name)
    );
    if (!files.length) return;
    event.preventDefault();
    acceptComposerFiles(files);
  }

  function handleComposerDragEnter(event: DragEvent<HTMLElement>) {
    if (!enabled.files || !onFilesSelected || !dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    fileDragDepthRef.current += 1;
    setFileDropActive(true);
  }

  function handleComposerDragOver(event: DragEvent<HTMLElement>) {
    if (!enabled.files || !onFilesSelected || !dataTransferHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }

  function handleComposerDragLeave(event: DragEvent<HTMLElement>) {
    if (!fileDropActive) return;
    event.preventDefault();
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
    if (fileDragDepthRef.current === 0) setFileDropActive(false);
  }

  function handleComposerDrop(event: DragEvent<HTMLElement>) {
    if (!enabled.files || !onFilesSelected) return;
    const files = filesFromDataTransfer(event.dataTransfer);
    if (!files.length) return;
    event.preventDefault();
    fileDragDepthRef.current = 0;
    setFileDropActive(false);
    acceptComposerFiles(files);
  }

  function selectMention(agent: AgentInputComposerAgent) {
    if (agent.disabled) {
      agent.onUnavailable?.();
      return;
    }
    applyComposerToken(composerAgentToken(agent.name));
    if (
      !selectedParticipants.some((item) => item.kind === 'agent' && sameAgentSelection(item, agent))
    ) {
      onSelectedParticipantsChange?.([...selectedParticipants, agentParticipant(agent)]);
    }
  }

  function selectQuickCommand(command: (typeof composerQuickCommands)[number]) {
    applyComposerToken(composerSkillToken(command.name));
  }

  function selectCollaborationMode(mode: AgentInputComposerCollaborationMode) {
    onCollaborationModeChange(mode);
    applyComposerToken(composerModeToken(mode));
  }

  function closeRuntimeModeMenu() {
    dismissComposerTrigger();
    if (plusMenuOpen) plusTriggerRef.current?.focus();
  }

  function selectComposerCommand(command: AgentInputComposerCommand) {
    if (command.disabled || command.pending || inputDisabled) return;
    if (command.onExecute) {
      if (!plusMenuOpen) {
        if (value.trim() === (command.command ?? composerCommandToken(command.id))) {
          onValueChange('');
        } else if (composerTrigger) {
          onValueChange(value.slice(0, composerTrigger.start) + value.slice(composerTrigger.end));
        }
      }
      setPlusMenuOpen(false);
      command.onExecute();
      return;
    }
    if (command.placement === 'leading') {
      let remaining = (
        composerTrigger
          ? value.slice(0, composerTrigger.start) + value.slice(composerTrigger.end)
          : value
      ).trimStart();
      for (const previous of commands.filter((entry) => entry.placement === 'leading')) {
        const token = composerCommandToken(previous.id);
        if (
          remaining === token ||
          remaining.startsWith(`${token} `) ||
          remaining.startsWith(`${token}\n`)
        ) {
          remaining = remaining.slice(token.length).trimStart();
          break;
        }
      }
      const next = `${command.command ?? composerCommandToken(command.id)} ${remaining}`;
      onValueChange(next);
      setPlusMenuOpen(false);
      focusComposerAt(next, next.length);
      return;
    }
    applyComposerToken(command.command ?? composerCommandToken(command.id));
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (selectedCommand && !value && event.key === 'Backspace' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      selectedCommand.onRemove();
      return;
    }
    if (!event.nativeEvent.isComposing && (event.key === 'Backspace' || event.key === 'Delete')) {
      const { selectionStart, selectionEnd } = event.currentTarget;
      for (const token of inlineTokens) {
        const start = composerTokenIndex(value, token);
        const end = start + token.length;
        if (start < 0) continue;
        if (
          selectionStart === selectionEnd &&
          ((event.key === 'Backspace' && selectionStart > start && selectionStart <= end) ||
            (event.key === 'Delete' && selectionStart >= start && selectionStart < end))
        ) {
          event.preventDefault();
          removeDeletedInlineSelections(value.slice(0, start) + value.slice(end));
          const next = value.slice(0, start) + value.slice(end);
          onValueChange(next);
          focusComposerAt(next, start);
          return;
        }
      }
    }

    if (composerTrigger && event.key === 'Escape') {
      event.preventDefault();
      const nextValue = `${value.slice(0, composerTrigger.start)}${value.slice(composerTrigger.end)}`;
      onValueChange(nextValue);
      return;
    }
    if (composerTrigger && event.key === 'Enter') {
      if (event.nativeEvent.isComposing) return;
      event.preventDefault();
      selectFirstPaletteMatch();
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    // A phone keyboard's return key inserts a line break. Sending remains an
    // explicit tap; a hardware keyboard can still use Ctrl/Cmd+Enter.
    if (mobile && !event.ctrlKey && !event.metaKey) return;
    if (unavailableCommand) {
      event.preventDefault();
      return;
    }
    if (localCommand) {
      event.preventDefault();
      selectComposerCommand(localCommand);
      return;
    }
    if (execution?.busy && actionLayout !== 'single') {
      if (canStageComposerDraft()) {
        event.preventDefault();
        stageComposerDraft();
      }
      return;
    }
    if (normalSubmitDisabled) {
      return;
    }
    event.preventDefault();
    if ((event.metaKey || event.ctrlKey) && onModifiedSubmit) void onModifiedSubmit();
    else void onSubmit();
  }

  function removeDeletedInlineSelections(next: string) {
    const removed = (token: string) =>
      composerTokenIndex(value, token) >= 0 && composerTokenIndex(next, token) < 0;
    for (const { group, item, members } of inlineSkills) {
      if (removed(composerSkillToken(item.name)))
        members.forEach((member) => group.onToggle(member, false));
    }
    const participants = selectedParticipants.filter(
      (item) => !removed(composerAgentToken(item.name))
    );
    if (participants.length !== selectedParticipants.length)
      onSelectedParticipantsChange?.(participants);
  }

  function openModelMenu() {
    keepModelMenuFocus.current = false;
    setModelMenuOpen(true);
    const selectedOption = modelOptions.find((option) => option.value === effectiveModelId);
    const providerKey = selectedOption?.providerKey ?? personalProviderId ?? modelProviders[0]?.key;
    setModelProviderKey(providerKey);
    onModelProvidersReload?.();
    if (providerKey) onModelProviderSelect?.(providerKey);
    setModelSearch('');
    setModelMenuView('root');
  }

  function closeModelMenu(restoreFocus = false) {
    focusProviderPanel.current = false;
    keepModelMenuFocus.current = false;
    setModelMenuOpen(false);
    setModelMenuView('root');
    setModelSearch('');
    if (restoreFocus) modelTriggerRef.current?.focus();
  }

  function selectModelOption(option: AgentInputComposerModelOption) {
    if (option.unavailableReason) return;
    onModelChange(option.value);
    closeModelMenu(true);
  }

  function openModelProviders(hover = false) {
    const menu = modelMenuRef.current;
    if (!menu || (hover && (mobile || modelMenuView !== 'root'))) return;
    const { left, right } = menu.getBoundingClientRect();
    const width =
      Number.parseFloat(
        getComputedStyle(menu).getPropertyValue('--composer-provider-flyout-width')
      ) || 232;
    const room = width + 24;
    const placement =
      mobile || (left < room && window.innerWidth - right < room)
        ? 'inline'
        : left >= room
          ? 'left'
          : 'right';
    if (hover && placement === 'inline') return;
    focusProviderPanel.current = !hover;
    setProviderPlacement(placement);
    setModelMenuView('providers');
    if (!hover && modelMenuView === 'providers') {
      modelProviderPanelRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
      focusProviderPanel.current = false;
    }
  }

  function closeModelProviders(preserveFocus = false) {
    if (modelProviderPanelRef.current?.contains(document.activeElement)) {
      modelProviderTriggerRef.current?.focus();
    }
    keepModelMenuFocus.current = preserveFocus;
    setModelMenuView('root');
  }

  function renderModelOption(option: AgentInputComposerModelOption) {
    const details = option.providerKey ? providerDetails.get(option.providerKey) : undefined;
    const selected = !automaticModelSelected && option.value === effectiveModelOption?.value;
    return (
      <button
        key={option.value}
        type="button"
        className="agent-home-model-choice"
        role="menuitemradio"
        aria-label={interfaceCopy('{{v0}}，供应商：{{v1}}', {
          v0: option.label,
          v1: [option.providerName, details?.label].filter(Boolean).join(' · ')
        })}
        aria-checked={selected}
        disabled={Boolean(option.unavailableReason)}
        aria-description={[option.capabilities, ...(option.marks ?? [])]
          .filter(Boolean)
          .join(' · ')}
        title={[
          option.unavailableReason,
          option.providerName,
          option.personalDirect ? interfaceCopy('个人供应商 · 直接使用') : undefined,
          option.capabilities,
          ...(option.marks ?? [])
        ]
          .filter(Boolean)
          .join(' · ')}
        onClick={() => selectModelOption(option)}
      >
        <span className="agent-home-model-option-copy">
          <span className="agent-home-model-option-title">
            <b>{option.label}</b>
            {option.marks?.map((mark) => (
              <span key={mark} className="agent-home-model-badge">
                {mark}
              </span>
            ))}
          </span>
          {option.unavailableReason ? <small>{option.unavailableReason}</small> : null}
        </span>
        {selected ? <Check size={16} aria-hidden /> : null}
      </button>
    );
  }

  const hasComposerContent = Boolean(
    hasAdditionalContent ||
    pluginControl?.selectionPrompt ||
    selectedCommand ||
    value.trim() ||
    attachments.length ||
    contentReferences.length ||
    messageReferences.length
  );
  // Admission retains the submitted draft until the server accepts it. That
  // retained content must not hide cancellation while the request is pending.
  const interruptAction = Boolean(
    execution?.busy &&
    (!mobileHome || (execution.stop && execution.stop.visible !== false)) &&
    (execution.stop?.pending || submitPending || !hasComposerContent)
  );
  const unavailableSelectedAgent = agents.find(
    (agent) =>
      agent.disabled && selectedParticipants.some((item) => sameAgentSelection(item, agent))
  );
  const normalSubmitDisabled = localCommand
    ? Boolean(inputDisabled || submitPending || localCommand.disabled || localCommand.pending)
    : Boolean(
        unavailableCommand ||
        unavailableSelectedAgent ||
        loadingAgentMention ||
        unresolvedAgentMention ||
        (actionLayout === 'single' && execution?.busy && execution.stop?.pending) ||
        submitDisabled ||
        (enabled.model && (modelsError || modelUnavailableReason) && !allowSubmitWithModelError) ||
        submitPending ||
        inputDisabled ||
        (!hasComposerContent && !pluginControl?.selectionPrompt) ||
        attachments.some((item) => item.state === 'uploading') ||
        (actionLayout === 'single' && attachments.some((item) => item.state === 'error'))
      );
  const singleActionDisabled = interruptAction
    ? !execution?.stop ||
      execution.stop.visible === false ||
      Boolean(execution.stop.disabled || execution.stop.pending)
    : normalSubmitDisabled;
  const appendDisabled =
    Boolean(unavailableSelectedAgent) ||
    loadingAgentMention ||
    unresolvedAgentMention ||
    Boolean(execution?.append?.disabled) ||
    inputDisabled ||
    !value.trim() ||
    attachments.length > 0 ||
    messageReferences.length > 0 ||
    contentReferences.length > 0;
  const draftActionsDisabled = Boolean(execution?.append?.pending) || Boolean(dispatchingDraftId);

  function canStageComposerDraft() {
    return (
      actionLayout !== 'single' && Boolean(execution?.busy && execution.append) && !appendDisabled
    );
  }

  function stageComposerDraft() {
    const text = value.trim();
    if (!canStageComposerDraft() || !text) return;
    draftIdRef.current += 1;
    setDraftQueue((current) => [...current, { id: `draft-${draftIdRef.current}`, text }]);
    onValueChange('');
  }

  function editComposerDraft(id: string) {
    const item = draftQueue.find((draft) => draft.id === id);
    if (!item || draftActionsDisabled) return;
    const current = value.trim();
    setDraftQueue((queue) => {
      const remaining = queue.filter((draft) => draft.id !== id);
      if (!current) return remaining;
      draftIdRef.current += 1;
      return [...remaining, { id: `draft-${draftIdRef.current}`, text: current }];
    });
    setOpenDraftActionId(undefined);
    onValueChange(item.text);
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }

  function removeComposerDraft(id: string) {
    if (draftActionsDisabled && dispatchingDraftId === id) return;
    setDraftQueue((current) => current.filter((draft) => draft.id !== id));
    if (openDraftActionId === id) setOpenDraftActionId(undefined);
  }

  async function dispatchComposerDraft(id: string, mode: 'steer' | 'queue') {
    const item = draftQueue.find((draft) => draft.id === id);
    const append = execution?.append;
    if (!item || !append || draftActionsDisabled || append.disabled) return;
    setDispatchingDraftId(id);
    setOpenDraftActionId(undefined);
    try {
      const result = await (mode === 'steer'
        ? append.onSteer(item.text)
        : append.onQueue(item.text));
      if (result !== false) {
        setDraftQueue((current) => current.filter((draft) => draft.id !== id));
      }
    } finally {
      setDispatchingDraftId(undefined);
    }
  }

  const activeTaskModeLabel = taskMode?.goal?.active
    ? interfaceCopy('目标')
    : taskMode && taskMode.value !== 'execute'
      ? taskModeName(taskMode.value)
      : undefined;
  const hasMobileOptions =
    (mobileHome && Boolean(usageMeter)) ||
    (enabled.permission && permissionStatus !== 'remote') ||
    enabled.model ||
    Boolean(
      pluginControl ||
      selectedCommand ||
      activeTaskModeLabel ||
      (execution?.busy &&
        actionLayout !== 'single' &&
        (execution.pause?.visible ||
          execution.continue?.visible ||
          (hasComposerContent &&
            execution.append &&
            execution.stop &&
            execution.stop.visible !== false)))
    );
  function closeMobileMenus() {
    setPermissionOpen(false);
    setModelMenuOpen(false);
    setPluginMenuOpen(false);
    dismissComposerTrigger();
  }

  function focusComposerAfterPluginDismiss() {
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }

  const plusControl =
    enabled.extensions && (!mobileHome || mobileAddActions.length) ? (
      <button
        ref={plusTriggerRef}
        className="agent-home-circle-action agent-home-extension-trigger"
        type="button"
        aria-label={interfaceCopy('打开扩展菜单')}
        aria-haspopup="listbox"
        aria-busy={attachmentPickerBusy || undefined}
        aria-expanded={plusMenuOpen}
        onPointerDown={(event) => {
          if (event.button === 0 && document.activeElement === composerInputRef.current)
            event.preventDefault();
        }}
        onClick={activatePlusTrigger}
      >
        {attachmentPickerBusy ? (
          <LoaderCircle
            className="agent-home-spin"
            size={20}
            aria-label={interfaceCopy('正在添加附件')}
          />
        ) : mobileHome ? (
          <span className="mobile-home-composer-plus" aria-hidden />
        ) : (
          <Plus size={20} aria-hidden />
        )}
      </button>
    ) : null;

  const taskModeSelection =
    taskMode && activeTaskModeLabel ? (
      <button
        type="button"
        className="agent-home-command-selection agent-home-task-mode-selection"
        aria-label={interfaceCopy('移除指令 {{v0}}', { v0: activeTaskModeLabel })}
        disabled={inputDisabled || Boolean(taskMode.disabledReason)}
        onClick={() => {
          taskMode.onChange('execute');
          composerInputRef.current?.focus({ preventScroll: true });
        }}
      >
        {taskMode.goal?.active ? (
          <Target size={16} aria-hidden />
        ) : taskMode.value === 'ask' ? (
          <MessageSquare size={16} aria-hidden />
        ) : (
          <ListTodo size={16} aria-hidden />
        )}
        <span>{activeTaskModeLabel}</span>
        <X size={12} aria-hidden />
      </button>
    ) : null;

  const composerStartControls = (
    <>
      {!mobile ? plusControl : null}
      {enabled.permission && !(mobile && permissionStatus === 'remote') ? (
        <SlotOutlet
          name="session.composer.permission-level"
          owner={{
            scopeKey: slotScope + permissionOwner,
            permission,
            permissionStatus,
            sessionId: permissionSessionId,
            permissionPending,
            permissionOpen,
            setPermissionOpen,
            fullAccessConfirmOpen,
            setFullAccessConfirmOpen,
            onPermissionChange,
            onOpenPermissionDocs
          }}
        />
      ) : null}
      {!mobile ? taskModeSelection : null}
      {selectedCommand ? (
        <button
          type="button"
          className="agent-home-command-selection"
          aria-label={interfaceCopy('移除指令 {{v0}}', { v0: selectedCommand.item.name })}
          title={interfaceCopy('{{v0}}\n{{v1}}\n点击取消选择', {
            v0: selectedCommand.item.name,
            v1: selectedCommand.item.command ?? composerCommandToken(selectedCommand.item.id)
          })}
          disabled={inputDisabled}
          onClick={() => {
            selectedCommand.onRemove();
            requestAnimationFrame(() => composerInputRef.current?.focus());
          }}
        >
          <TerminalSquare size={16} aria-hidden />
          <span>{selectedCommand.item.name}</span>
          <X size={12} className="agent-home-command-selection-remove" aria-hidden />
        </button>
      ) : null}
      {pluginControl?.references?.length ? (
        <SessionPluginReferenceStrip
          references={pluginControl.references}
          readOnly={inputDisabled || Boolean(pluginControl.disabled)}
          open={pluginListOpen}
          onOpenChange={(open) => {
            setPluginListOpen(open);
            if (!open && mobile) focusComposerAfterPluginDismiss();
          }}
          focusInput={focusComposerAfterPluginDismiss}
        />
      ) : null}
    </>
  );
  const inlineProviders =
    modelMenuView === 'providers' && (mobile || providerPlacement === 'inline');
  const modelProviderPanel =
    modelMenuView === 'providers' ? (
      <section
        ref={modelProviderPanelRef}
        id={slotScope + '-model-providers'}
        className="agent-home-model-provider-panel"
        data-placement={inlineProviders ? 'inline' : providerPlacement}
      >
        {inlineProviders ? (
          <header className="agent-home-model-submenu-header">
            <button
              type="button"
              aria-label={interfaceCopy('返回选择模型')}
              onClick={() => closeModelProviders()}
            >
              <ChevronLeft size={16} aria-hidden />
            </button>
            <h3>{interfaceCopy('模型供应商')}</h3>
          </header>
        ) : null}
        <nav className="agent-home-model-provider-list" aria-label={interfaceCopy('模型供应商')}>
          {[...providerGroups].map(([name, providers]) => (
            <div key={name} className="agent-home-model-provider-group">
              {providers.length > 1 ? (
                <div className="agent-home-model-group-title" title={name}>
                  {name}
                </div>
              ) : null}
              {providers.map((provider) => {
                const details = providerDetails.get(provider.key);
                const selected = provider.key === activeModelProvider?.key;
                const label = providerDisplayName(provider);
                return (
                  <button
                    key={provider.key}
                    type="button"
                    className="agent-home-model-provider-option"
                    aria-label={[
                      provider.name,
                      provider.personal
                        ? interfaceCopy('个人供应商')
                        : interfaceCopy('{{v0}} 个模型', { v0: provider.models.length }),
                      details?.label
                    ]
                      .filter(Boolean)
                      .join('，')}
                    aria-pressed={selected}
                    onClick={() => {
                      setModelProviderKey(provider.key);
                      setModelSearch('');
                      onModelProviderSelect?.(provider.key);
                      closeModelProviders();
                    }}
                  >
                    {providers.length === 1 ? (
                      <ModelBrandMark
                        label={provider.name}
                        logoCandidates={provider.logoCandidates}
                      />
                    ) : null}
                    <span className="agent-home-model-option-copy">
                      <b title={label}>{label}</b>
                    </span>
                    {selected ? <Check size={16} aria-hidden /> : null}
                  </button>
                );
              })}
            </div>
          ))}
          {modelProvidersError ? (
            <StatusNotice as="div" tone="error" role="alert" className="agent-home-model-recovery">
              <p>{modelProvidersError}</p>
              {onModelProvidersReload ? (
                <button type="button" onClick={onModelProvidersReload}>
                  {interfaceCopy('重试加载供应商')}
                </button>
              ) : null}
            </StatusNotice>
          ) : null}
        </nav>
        {onModelsConfigure ? (
          <button
            className="agent-home-model-manage"
            type="button"
            role="menuitem"
            onClick={() => {
              closeModelMenu();
              onModelsConfigure();
            }}
          >
            <Settings2 size={16} aria-hidden />
            {interfaceCopy('管理模型')}
          </button>
        ) : null}
      </section>
    ) : null;
  const composerSettingsControls = (
    <>
      {mobile ? null : usageMeter}
      {pluginControl && (actionLayout !== 'single' || pluginCapability || !enabled.extensions) ? (
        <Popover
          open={Boolean(pluginCapability) && pluginMenuOpen}
          onOpenChange={(open) => {
            setPluginMenuOpen(open);
            if (open) pluginCapability?.onOpen?.();
          }}
          trigger="click"
          placement="topLeft"
          arrow={false}
          content={
            pluginCapability ? (
              <div
                className="agent-home-application-picker"
                role="listbox"
                aria-label={interfaceCopy('本轮插件工具')}
                aria-multiselectable
              >
                <ComposerCapabilityList
                  group={pluginCapability}
                  onPick={(item) => pickCapability(pluginCapability, item, false)}
                />
              </div>
            ) : null
          }
        >
          <button
            type="button"
            className="agent-home-circle-action agent-home-application-control"
            aria-label={
              pluginControl.accessibleLabel ??
              interfaceCopy('{{v0}}，当前 {{v1}} 项', {
                v0: pluginControl.label ?? interfaceCopy('插件'),
                v1: pluginControl.count
              })
            }
            title={pluginControl.detail}
            disabled={pluginControl.disabled}
            onClick={pluginControl.onOpen}
            aria-haspopup={pluginCapability ? 'listbox' : undefined}
            aria-expanded={pluginCapability ? pluginMenuOpen : undefined}
          >
            <SpectrumIcon name="plugin" size={16} />
          </button>
        </Popover>
      ) : null}
      {enabled.model ? (
        <Popover
          open={modelMenuOpen}
          onOpenChange={(open) => {
            if (open && modelUnavailableReason && onModelsConfigure) {
              onModelsConfigure();
              return;
            }
            if (open) openModelMenu();
            else closeModelMenu();
          }}
          trigger="click"
          placement="topRight"
          arrow={false}
          classNames={{ root: 'agent-home-model-popover-shell' }}
          align={{ overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true } }}
          content={
            <div
              className="agent-home-model-menu"
              ref={modelMenuRef}
              onPointerLeave={(event) => {
                if (
                  event.pointerType === 'mouse' &&
                  modelMenuView === 'providers' &&
                  !inlineProviders
                )
                  closeModelProviders(true);
              }}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Escape') {
                  event.preventDefault();
                  if (modelMenuView === 'providers') closeModelProviders();
                  else if (modelMenuView === 'parameter') setModelMenuView('root');
                  else closeModelMenu(true);
                  return;
                }
                if (event.target instanceof HTMLInputElement) return;
                const target = event.target;
                if (!(target instanceof HTMLElement)) return;
                const reasoning = target.closest('.agent-home-model-reasoning-options');
                const directionKeys = reasoning
                  ? ['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp']
                  : ['ArrowDown', 'ArrowUp'];
                if (!directionKeys.includes(event.key) && !['Home', 'End'].includes(event.key))
                  return;
                event.preventDefault();
                const scope =
                  reasoning ??
                  target.closest('.agent-home-model-provider-panel') ??
                  event.currentTarget;
                const controls = Array.from(
                  scope.querySelectorAll<HTMLElement>(
                    ':is(button, input):not(:disabled):not(.ant-input-clear-icon)'
                  )
                );
                if (!controls.length) return;
                const index = controls.indexOf(document.activeElement as HTMLElement);
                const next =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? controls.length - 1
                      : (index +
                          (['ArrowDown', 'ArrowRight'].includes(event.key) ? 1 : -1) +
                          controls.length) %
                        controls.length;
                controls[next]?.focus();
              }}
              role="menu"
              aria-label={interfaceCopy('任务偏好')}
            >
              {modelProviderPanel}
              {!inlineProviders && (modelMenuView !== 'parameter' || !activeParameter) ? (
                <div className="agent-home-model-main">
                  {!normalizedModelSearch ? (
                    <button
                      className="agent-home-model-provider-trigger"
                      ref={modelProviderTriggerRef}
                      type="button"
                      role="menuitem"
                      aria-label={interfaceCopy('模型供应商')}
                      aria-expanded={modelMenuView === 'providers'}
                      aria-controls={
                        modelMenuView === 'providers' ? slotScope + '-model-providers' : undefined
                      }
                      onPointerEnter={(event) => {
                        if (event.pointerType === 'mouse') openModelProviders(true);
                      }}
                      onClick={() => openModelProviders()}
                    >
                      <ModelBrandMark
                        label={activeModelProvider?.name ?? interfaceCopy('系统')}
                        logoCandidates={activeModelProvider?.logoCandidates ?? []}
                        system={!activeModelProvider}
                      />
                      <span className="agent-home-model-option-copy">
                        <b className="agent-home-model-provider-name">
                          {activeModelProvider
                            ? providerDisplayName(activeModelProvider)
                            : interfaceCopy('模型供应商')}
                        </b>
                      </span>
                      <ChevronRight size={16} aria-hidden />
                    </button>
                  ) : null}
                  {modelProvidersError && !normalizedModelSearch && modelMenuView === 'root' ? (
                    <StatusNotice
                      as="div"
                      tone="error"
                      role="alert"
                      className="agent-home-model-recovery"
                    >
                      <p>{modelProvidersError}</p>
                      {onModelProvidersReload ? (
                        <button type="button" onClick={onModelProvidersReload}>
                          {interfaceCopy('重试加载供应商')}
                        </button>
                      ) : null}
                    </StatusNotice>
                  ) : null}
                  <div className="agent-home-model-picker">
                    <div className="agent-home-model-search">
                      <UnifiedSearchInput
                        type="search"
                        aria-label={interfaceCopy('搜索模型')}
                        placeholder={interfaceCopy('搜索模型')}
                        value={modelSearch}
                        onChange={(value) => {
                          if (modelMenuView === 'providers') closeModelProviders(true);
                          setModelSearch(value);
                        }}
                      />
                    </div>
                    <div
                      className="agent-home-model-choice-list"
                      role="group"
                      aria-label={
                        normalizedModelSearch
                          ? interfaceCopy('模型搜索结果')
                          : (activeModelProvider?.name ?? interfaceCopy('模型'))
                      }
                    >
                      {automaticModelMode && !modelReadOnly && !normalizedModelSearch ? (
                        <button
                          type="button"
                          className="agent-home-model-choice"
                          role="menuitemradio"
                          aria-checked={automaticModelSelected}
                          aria-label={interfaceCopy('自动')}
                          aria-description={automaticModelDescription}
                          onClick={() => {
                            onModelChange('auto');
                            closeModelMenu(true);
                          }}
                        >
                          <span className="agent-home-model-option-copy">
                            <span className="agent-home-model-option-title">
                              <b>{interfaceCopy('自动')}</b>
                            </span>
                            <small>{automaticModelDescription}</small>
                          </span>
                          {automaticModelSelected ? <Check size={16} aria-hidden /> : null}
                        </button>
                      ) : null}
                      {modelsError || modelUnavailableReason ? (
                        <StatusNotice
                          as="div"
                          tone="error"
                          className="agent-home-model-recovery"
                          role="alert"
                        >
                          <p>{modelsError || modelUnavailableReason}</p>
                          <div>
                            {onModelsReload ? (
                              <button
                                type="button"
                                disabled={modelsLoading}
                                onClick={onModelsReload}
                              >
                                {modelsLoading
                                  ? interfaceCopy('正在刷新…')
                                  : interfaceCopy('刷新模型')}
                              </button>
                            ) : null}
                            {onModelsConfigure ? (
                              <button
                                type="button"
                                onClick={() => {
                                  closeModelMenu();
                                  onModelsConfigure();
                                }}
                              >
                                {interfaceCopy('配置会话模型')}
                              </button>
                            ) : null}
                          </div>
                        </StatusNotice>
                      ) : null}
                      {!normalizedModelSearch && activeModelProvider?.warning ? (
                        <StatusNotice
                          as="p"
                          tone="error"
                          className="agent-home-model-empty"
                          role="alert"
                        >
                          {activeModelProvider.warning}
                        </StatusNotice>
                      ) : null}
                      {!normalizedModelSearch && activeModelProvider?.loading ? (
                        <ContentState
                          busy
                          title={interfaceCopy('正在加载该供应商的模型…')}
                          className="agent-home-model-empty"
                        />
                      ) : !normalizedModelSearch && activeModelProvider?.error ? (
                        <StatusNotice
                          as="div"
                          tone="error"
                          className="agent-home-model-empty"
                          role="alert"
                        >
                          <p>{activeModelProvider.error}</p>
                          <button
                            type="button"
                            onClick={() => onModelProviderSelect?.(activeModelProvider.key)}
                          >
                            {interfaceCopy('重试加载模型')}
                          </button>
                        </StatusNotice>
                      ) : normalizedModelSearch && searchGroups.length ? (
                        searchGroups.map(({ provider, matches, needsLoad }) => {
                          const source = [provider.name, providerDetail(provider.key)]
                            .filter(Boolean)
                            .join(' · ');
                          return (
                            <div key={provider.key} role="group" aria-label={source}>
                              <div className="agent-home-model-group-title" title={source}>
                                {source}
                              </div>
                              {matches.map(renderModelOption)}
                              {needsLoad ? (
                                <StatusNotice
                                  as="div"
                                  tone={provider.error ? 'error' : 'info'}
                                  className="agent-home-model-recovery"
                                  role={provider.error ? 'alert' : undefined}
                                >
                                  {provider.error ? <p>{provider.error}</p> : null}
                                  <button
                                    type="button"
                                    disabled={provider.loading}
                                    onClick={() => onModelProviderSelect?.(provider.key)}
                                  >
                                    {interfaceCopy(
                                      provider.loading
                                        ? '加载中…'
                                        : provider.error
                                          ? '重试加载模型'
                                          : '加载模型'
                                    )}
                                  </button>
                                </StatusNotice>
                              ) : null}
                            </div>
                          );
                        })
                      ) : !normalizedModelSearch && orderedProviderModels.length ? (
                        orderedProviderModels.map(renderModelOption)
                      ) : (
                        <StatusNotice
                          as="p"
                          tone={
                            modelsError
                              ? 'error'
                              : modelsLoading
                                ? 'loading'
                                : normalizedModelSearch
                                  ? 'neutral'
                                  : activeModelProvider?.personal &&
                                      !activeModelProvider.modelsLoaded
                                    ? 'info'
                                    : activeModelProvider?.personal && !normalizedModelSearch
                                      ? 'info'
                                      : 'neutral'
                          }
                          actions={
                            normalizedModelSearch && !modelsLoading && !modelsError ? (
                              <span className="agent-home-model-recovery">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setModelSearch('');
                                    modelMenuRef.current?.querySelector('input')?.focus();
                                  }}
                                >
                                  {interfaceCopy('清除搜索')}
                                </button>
                              </span>
                            ) : null
                          }
                          className="agent-home-model-empty"
                          role="status"
                        >
                          {modelsError ? (
                            interfaceCopy('模型列表加载失败')
                          ) : modelsLoading ? (
                            interfaceCopy('正在加载模型…')
                          ) : normalizedModelSearch ? (
                            <>
                              <strong>{interfaceCopy('未找到模型')}</strong>
                              {interfaceCopy('试试其他模型名，或检查服务是否已启用。')}
                            </>
                          ) : activeModelProvider?.personal && !activeModelProvider.modelsLoaded ? (
                            interfaceCopy('点击供应商加载模型')
                          ) : activeModelProvider?.personal && !normalizedModelSearch ? (
                            interfaceCopy('供应商暂未返回可用模型，点击供应商可重新加载')
                          ) : activeModelProvider ? (
                            interfaceCopy('没有匹配的模型')
                          ) : (
                            interfaceCopy('暂无可用模型')
                          )}
                        </StatusNotice>
                      )}
                      {normalizedModelSearch &&
                      modelProviders.some(
                        (provider) => provider.personal && !provider.modelsLoaded
                      ) ? (
                        <StatusNotice as="p" tone="info" className="agent-home-model-empty">
                          {interfaceCopy('搜索已加载的模型；个人供应商可点击加载更多模型。')}
                        </StatusNotice>
                      ) : null}
                    </div>
                  </div>
                  {!normalizedModelSearch && parameterControls.length ? (
                    <div className="agent-home-model-parameters">
                      {reasoningControl ? (
                        <div
                          className="agent-home-model-reasoning"
                          role="group"
                          aria-label={reasoningControl.label}
                        >
                          <span>{reasoningControl.label}</span>
                          <div className="agent-home-model-reasoning-options">
                            {inherited && reasoningControl.default === undefined && (
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={parameterValues[reasoningControl.id] === undefined}
                                onClick={() => selectParameter(reasoningControl, undefined)}
                              >
                                {defaultSummary(reasoningControl) ?? interfaceCopy('默认')}
                              </button>
                            )}
                            {reasoningControl.options?.map((option) => (
                              <button
                                key={option.value}
                                type="button"
                                role="menuitemradio"
                                aria-checked={parameterValues[reasoningControl.id] === option.value}
                                title={option.description}
                                onClick={() => selectParameter(reasoningControl, option.value)}
                              >
                                {option.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}
                      {parameterControls
                        .filter((control) => control !== reasoningControl)
                        .map((control) => (
                          <button
                            key={control.id}
                            type="button"
                            role="menuitem"
                            title={control.description}
                            onClick={() => {
                              setActiveParameterId(control.id);
                              setModelMenuView('parameter');
                            }}
                          >
                            <b>{control.label}</b>
                            <span>
                              {parameterSummary(control) ??
                                defaultSummary(control) ??
                                interfaceCopy('默认')}
                            </span>
                            <ChevronRight size={16} aria-hidden />
                          </button>
                        ))}
                    </div>
                  ) : null}
                </div>
              ) : modelMenuView === 'parameter' && activeParameter ? (
                <section className="agent-home-model-submenu">
                  <header className="agent-home-model-submenu-header">
                    <button
                      type="button"
                      aria-label={interfaceCopy('返回任务偏好')}
                      onClick={() => setModelMenuView('root')}
                    >
                      <ChevronLeft size={16} aria-hidden />
                    </button>
                    <h3>{activeParameter.label}</h3>
                  </header>
                  {activeParameter.description ? <p>{activeParameter.description}</p> : null}
                  {inherited &&
                    activeParameter.default === undefined &&
                    activeParameter.widget !== 'integer' && (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={parameterValues[activeParameter.id] === undefined}
                        onClick={() => {
                          selectParameter(activeParameter, undefined);
                          setModelMenuView('root');
                        }}
                      >
                        <span>
                          {defaultSummary(activeParameter) ?? interfaceCopy('跟随服务默认')}
                        </span>
                        {parameterValues[activeParameter.id] === undefined && (
                          <Check size={16} aria-hidden />
                        )}
                      </button>
                    )}
                  {activeParameter.widget === 'select' ? (
                    (activeParameter.options ?? []).map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={parameterValues[activeParameter.id] === option.value}
                        onClick={() => {
                          selectParameter(activeParameter, option.value);
                          setModelMenuView('root');
                        }}
                      >
                        <span>{option.label}</span>
                        {parameterValues[activeParameter.id] === option.value ? (
                          <Check size={16} aria-hidden />
                        ) : null}
                      </button>
                    ))
                  ) : activeParameter.widget === 'toggle' ? (
                    [true, false].map((option) => (
                      <button
                        key={String(option)}
                        type="button"
                        role="menuitemradio"
                        aria-checked={parameterValues[activeParameter.id] === option}
                        onClick={() => {
                          selectParameter(activeParameter, option);
                          setModelMenuView('root');
                        }}
                      >
                        <span>{option ? interfaceCopy('开启') : interfaceCopy('关闭')}</span>
                        {parameterValues[activeParameter.id] === option ? (
                          <Check size={16} aria-hidden />
                        ) : null}
                      </button>
                    ))
                  ) : (
                    <label>
                      <span>{activeParameter.label}</span>
                      <InputNumber
                        aria-label={activeParameter.label}
                        min={activeParameter.minimum}
                        max={activeParameter.maximum}
                        precision={0}
                        placeholder={interfaceCopy('跟随服务默认')}
                        value={
                          parameterValues[activeParameter.id] === undefined
                            ? null
                            : Number(parameterValues[activeParameter.id])
                        }
                        onChange={(next) => selectParameter(activeParameter, next ?? undefined)}
                      />
                    </label>
                  )}
                </section>
              ) : null}
            </div>
          }
        >
          <button
            className="agent-home-model-config"
            ref={modelTriggerRef}
            type="button"
            aria-label={
              modelReadOnly
                ? interfaceCopy('当前模型：{{v0}}', { v0: triggerModelName })
                : interfaceCopy('配置模型与执行偏好')
            }
            disabled={modelReadOnly}
            aria-expanded={modelMenuOpen}
            title={[selectedModel, selectedModelCapabilities, primaryParameterSummary]
              .filter(Boolean)
              .join(' · ')}
          >
            {mobile ? (
              <span className="mobile-home-composer-model" aria-hidden />
            ) : (
              <>
                <Settings2 className="agent-home-model-config-icon" size={18} aria-hidden />
                <span className="agent-home-model-config-name">{triggerModelName}</span>
                {modelReadOnly ? null : <ChevronDown size={14} aria-hidden />}
              </>
            )}
          </button>
        </Popover>
      ) : null}
    </>
  );
  const composerPluginActions = enabled.pluginActions ? (
    <SlotOutlet
      name="composer.actions"
      owner={{
        scopeKey: slotScope,
        value,
        onValueChange,
        disabled: inputDisabled,
        disabledReason: slotDisabledReason,
        actions: slotActions,
        menuLabel: slotActionsLabel,
        onConfigure: onConfigureActions
      }}
    />
  ) : null;

  const queueControl = (
    <>
      {enabled.submit && execution?.append ? (
        <button
          className="agent-home-send"
          type="button"
          aria-label={submitLabel}
          title={interfaceCopy('发送到候选队列，再选择立即发出或排队')}
          disabled={appendDisabled}
          onClick={stageComposerDraft}
        >
          <ArrowUp size={21} aria-hidden />
        </button>
      ) : null}
    </>
  );
  const pauseControl = (
    <>
      {execution?.pause?.visible ? (
        <button
          className="agent-home-send agent-home-pause-control"
          type="button"
          aria-label={
            execution?.pause.pending
              ? (execution?.pause.pendingLabel ?? interfaceCopy('正在暂停执行'))
              : (execution?.pause.label ?? interfaceCopy('暂停执行'))
          }
          title={execution?.pause.title ?? interfaceCopy('当前步骤完成后暂停')}
          disabled={execution?.pause.disabled}
          onClick={execution?.pause.onAction}
        >
          {execution?.pause.pending ? (
            <LoaderCircle className="agent-home-spin" size={18} aria-hidden />
          ) : (
            <Pause size={18} fill="currentColor" aria-hidden />
          )}
        </button>
      ) : null}
    </>
  );
  const resumeControl = (
    <>
      {execution?.continue?.visible ? (
        <button
          className="agent-home-send agent-home-pause-control"
          type="button"
          aria-label={
            execution?.continue.pending
              ? (execution?.continue.pendingLabel ?? interfaceCopy('正在继续执行'))
              : (execution?.continue.label ?? interfaceCopy('继续执行'))
          }
          disabled={execution?.continue.disabled}
          onClick={execution?.continue.onAction}
        >
          {execution?.continue.pending ? (
            <LoaderCircle className="agent-home-spin" size={18} aria-hidden />
          ) : (
            <Play size={18} fill="currentColor" aria-hidden />
          )}
        </button>
      ) : null}
    </>
  );
  const stopControl = (
    <>
      {execution?.stop && execution?.stop.visible !== false ? (
        <button
          className="agent-home-send agent-home-stop"
          type="button"
          aria-label={
            execution?.stop.pending
              ? (execution?.stop.pendingLabel ?? interfaceCopy('正在停止当前执行'))
              : (execution?.stop.label ?? interfaceCopy('停止当前执行'))
          }
          title={execution?.stop.title}
          disabled={execution?.stop.disabled}
          onClick={execution?.stop.onAction}
        >
          {execution?.stop.pending ? (
            <LoaderCircle className="agent-home-spin" size={18} aria-hidden />
          ) : (
            <Square size={16} fill="currentColor" aria-hidden />
          )}
        </button>
      ) : null}
    </>
  );
  const singleSubmitControl = enabled.submit ? (
    <button
      className="agent-home-send"
      type="button"
      data-action-state={singleActionDisabled ? 'disabled' : interruptAction ? 'interrupt' : 'send'}
      aria-label={
        interruptAction
          ? execution?.stop?.pending
            ? (execution.stop.pendingLabel ?? interfaceCopy('正在停止'))
            : mobileHome
              ? interfaceCopy('停止生成')
              : interfaceCopy('中断执行')
          : submitLabel
      }
      disabled={singleActionDisabled}
      onClick={(event) => {
        if (interruptAction) execution?.stop?.onAction();
        else if ((event.metaKey || event.ctrlKey) && onModifiedSubmit) void onModifiedSubmit();
        else void onSubmit();
      }}
    >
      {interruptAction && execution?.stop?.pending ? (
        <LoaderCircle className="agent-home-spin" size={20} aria-hidden />
      ) : interruptAction && mobileHome ? (
        <Pause size={19} fill="currentColor" aria-hidden />
      ) : interruptAction ? (
        <Square size={16} fill="currentColor" aria-hidden />
      ) : submitPending ? (
        <LoaderCircle className="agent-home-spin" size={20} aria-hidden />
      ) : mobileHome ? (
        <img src={sendIcon} width="22" height="22" alt="" />
      ) : (
        <ArrowUp size={20} aria-hidden />
      )}
    </button>
  ) : null;
  const normalSubmitControl = enabled.submit ? (
    <button
      className="agent-home-send"
      type="button"
      aria-label={submitLabel}
      disabled={normalSubmitDisabled}
      onClick={(event) => {
        if ((event.metaKey || event.ctrlKey) && onModifiedSubmit) void onModifiedSubmit();
        else void onSubmit();
      }}
    >
      {submitPending ? (
        <LoaderCircle className="agent-home-spin" size={20} aria-hidden />
      ) : (
        <ArrowUp size={21} aria-hidden />
      )}
    </button>
  ) : null;
  const composerSubmitControls =
    localCommand || unavailableCommand ? (
      normalSubmitControl
    ) : actionLayout === 'single' ? (
      singleSubmitControl
    ) : execution?.busy ? (
      <>
        {queueControl}
        {pauseControl}
        {resumeControl}
        {stopControl}
      </>
    ) : (
      normalSubmitControl
    );
  const mobileSubmitControl =
    localCommand || unavailableCommand
      ? normalSubmitControl
      : actionLayout === 'single'
        ? singleSubmitControl
        : execution?.busy
          ? hasComposerContent && execution.append
            ? queueControl
            : stopControl
          : normalSubmitControl;
  const mobileExecutionControls =
    actionLayout !== 'single' && execution?.busy ? (
      <>
        {pauseControl}
        {resumeControl}
        {hasComposerContent && execution.append ? stopControl : null}
      </>
    ) : null;

  function getComposerAlert() {
    if (alert) return { key: `parent:${alert.message}`, ...alert };

    const failedAttachment = attachments.find((item) => item.state === 'error');
    if (failedAttachment && !mobileHome) {
      return {
        key: `attachment:${failedAttachment.localId}:${failedAttachment.error ?? ''}`,
        message:
          failedAttachment.error || interfaceCopy('未能添加 {{v0}}', { v0: failedAttachment.name }),
        actionLabel: interfaceCopy('重新选择文件'),
        onAction:
          enabled.files && onFilesSelected && onAttachmentRemove && !onSelectFiles && !mediaDisabled
            ? () => replaceAttachment(failedAttachment.localId)
            : undefined
      };
    }

    if (enabled.model && modelExpired) {
      return {
        key: `model-expired:${modelId}`,
        message: interfaceCopy('模型已失效'),
        actionLabel: interfaceCopy('更换模型'),
        onAction: modelReadOnly ? undefined : openModelMenu
      };
    }

    if (enabled.model && actionLayout === 'single' && modelUnavailableReason) {
      return {
        key: `unavailable:${modelUnavailableReason}`,
        message: modelUnavailableReason,
        actionLabel: interfaceCopy('更换模型'),
        onAction: onModelsConfigure
      };
    }

    if (enabled.model && actionLayout === 'single' && modelsError) {
      return {
        key: `models:${modelsError}`,
        message: modelsError,
        actionLabel: interfaceCopy(onModelsReload ? '重试' : '更换模型'),
        onAction: onModelsReload ?? onModelsConfigure
      };
    }

    if (unavailableCommand) {
      return {
        key: 'command-unavailable',
        message: interfaceCopy('此指令已停用或暂不可用，请在插件管理中检查状态。')
      };
    }

    if (unresolvedAgentMention && !loadingAgentMention && !choosingLeadingFolder) {
      const agent = leadingMentionAgents.length === 1 ? leadingMentionAgents[0] : undefined;
      return {
        key: 'agent-unresolved',
        message: agent
          ? interfaceCopy('请确认这次请求的执行智能体。')
          : interfaceCopy('存在同名智能体，请从 @ 列表中选择具体的执行者后发送。'),
        actionLabel: agent?.disabled
          ? (agent.actionLabel ?? interfaceCopy('查看启用条件'))
          : agent && interfaceCopy('使用 {{v0}}', { v0: agent.name }),
        onAction: agent?.disabled
          ? agent.onUnavailable
          : agent && (() => onSelectedParticipantsChange?.([agentParticipant(agent)]))
      };
    }
  }

  const composerAlert = getComposerAlert();
  const visibleAlert = composerAlert?.key !== dismissedAlertKey ? composerAlert : undefined;
  const mobileExpanded =
    mobile &&
    (hasMobileOptions || mobileHome) &&
    Boolean(
      (mobileSurface !== 'home' && enabled.model && permissionStatus === 'remote') ||
      (mobileHome &&
        (mobileSurface === 'home'
          ? hasComposerContent || execution?.busy
          : hasMobileOptions || attachments.length)) ||
      mobileEditing ||
      plusMenuOpen ||
      permissionOpen ||
      modelMenuOpen ||
      pluginMenuOpen ||
      pluginListOpen ||
      fullAccessConfirmOpen
    );

  const composer = (
    <div
      data-mobile={mobile || undefined}
      data-mobile-expanded={mobileExpanded || undefined}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setMobileEditing(false);
      }}
      onKeyDown={(event) => {
        if (
          mobile &&
          event.key === 'Escape' &&
          (permissionOpen ||
            modelMenuOpen ||
            pluginMenuOpen ||
            (event.target instanceof Element && event.target.closest('.agent-home-mobile-options')))
        ) {
          event.preventDefault();
          event.stopPropagation();
          closeMobileMenus();
          composerInputRef.current?.focus();
        }
      }}
      onMouseDownCapture={(event) => {
        // Toolbar taps keep the phone keyboard and caret in place. Search
        // fields in portalled menus retain their normal focus behavior.
        // Cancel the focus-changing mouse event, not touch pointerdown:
        // WebKit needs the latter to synthesize the button's click.
        if (
          mobileExpanded &&
          document.activeElement === composerInputRef.current &&
          event.target instanceof Element &&
          event.target.closest(
            '.agent-home-mobile-options button, .agent-home-composer-actions button'
          )
        )
          event.preventDefault();
      }}
      data-layout={actionLayout}
      data-inset={inset || undefined}
      data-readonly={inputDisabled || undefined}
      data-submitting={submitPending || undefined}
      data-stopping={execution?.stop?.pending || undefined}
      className={`agent-input-composer${className ? ` ${className}` : ''}${
        fileDropActive ? ' is-dropping-files' : ''
      }`}
      onPaste={handleComposerPaste}
      onDragEnter={handleComposerDragEnter}
      onDragOver={handleComposerDragOver}
      onDragLeave={handleComposerDragLeave}
      onDrop={handleComposerDrop}
    >
      {pluginControl?.panel}
      {incomingShare?.remote && shareConfirmation === incomingShare.draft && !mediaDisabled && (
        <Modal
          title={interfaceCopy('接收系统分享？')}
          overlaySize="compact"
          centered
          open
          okText={interfaceCopy('确认接收')}
          cancelText={interfaceCopy('取消')}
          onCancel={() => setShareConfirmation(undefined)}
          onOk={() => {
            setShareConfirmation(undefined);
            incomingShare.receive();
          }}
        >
          {interfaceCopy('附件会立即上传到当前远端设备。文字会加入当前草稿，消息仍需你手动发送。')}
        </Modal>
      )}
      <Modal
        title={interfaceCopy('{{v0}} 状态', {
          v0: unavailableSelectedAgent?.name ?? interfaceCopy('智能体')
        })}
        overlaySize="compact"
        centered
        open={agentHelpOpen && !!unavailableSelectedAgent}
        onCancel={() => setAgentHelpOpen(false)}
        footer={null}
      >
        <StatusNotice as="p" tone="warning">
          {unavailableSelectedAgent?.description ||
            interfaceCopy('此智能体暂时无法接收任务，请在智能体列表中检查状态或选择其他智能体。')}
        </StatusNotice>
      </Modal>
      {enabled.suggestions && suggestions.length > 0 ? (
        <div className="agent-input-composer-suggestions" aria-label={interfaceCopy('建议提示词')}>
          {suggestions.map((suggestion, index) => (
            <button
              key={`${suggestion}-${index}`}
              type="button"
              className="agent-input-composer-suggestion"
              onClick={() => {
                onValueChange(suggestion);
                onSuggestionSelect?.(suggestion);
                requestAnimationFrame(() => composerInputRef.current?.focus());
              }}
            >
              <Sparkles size={12} aria-hidden />
              <span>{suggestion}</span>
            </button>
          ))}
        </div>
      ) : null}
      {leadingChrome || headerActions ? (
        <div
          className="agent-input-composer-chrome-row"
          style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}
        >
          {leadingChrome}
          {headerActions ? (
            <div
              style={{
                marginLeft: headerActionsAlign === 'end' ? 'auto' : undefined,
                order: headerActionsAlign === 'start' ? -1 : undefined,
                maxWidth: '100%'
              }}
            >
              {headerActions}
            </div>
          ) : null}
        </div>
      ) : null}
      {draftQueue.length ? (
        <section className="agent-home-draft-queue" aria-label={interfaceCopy('候选队列')}>
          <header className="agent-home-draft-queue-header">
            <span>
              {draftQueue.length} {interfaceCopy(' 条候选消息')}
            </span>
          </header>
          <ul className="agent-home-draft-queue-list">
            {draftQueue.map((item) => {
              const dispatching = dispatchingDraftId === item.id;
              return (
                <li key={item.id} className="agent-home-draft-queue-item">
                  <p>{item.text}</p>
                  <div className="agent-home-draft-queue-actions">
                    <Popover
                      trigger="click"
                      placement="topRight"
                      open={openDraftActionId === item.id}
                      onOpenChange={(open) => setOpenDraftActionId(open ? item.id : undefined)}
                      content={
                        <div
                          className="agent-home-draft-queue-menu"
                          role="menu"
                          aria-label={interfaceCopy('选择发送方式')}
                        >
                          <Button
                            htmlType="button"
                            role="menuitem"
                            disabled={draftActionsDisabled || Boolean(execution?.append?.disabled)}
                            onClick={() => void dispatchComposerDraft(item.id, 'steer')}
                          >
                            <CornerDownRight size={14} aria-hidden />
                            <span>{interfaceCopy('立即发出')}</span>
                          </Button>
                          <Button
                            htmlType="button"
                            role="menuitem"
                            disabled={draftActionsDisabled || Boolean(execution?.append?.disabled)}
                            onClick={() => void dispatchComposerDraft(item.id, 'queue')}
                          >
                            <ListPlus size={14} aria-hidden />
                            <span>{interfaceCopy('排队')}</span>
                          </Button>
                        </div>
                      }
                    >
                      <Button
                        htmlType="button"
                        aria-label={interfaceCopy('选择发送方式')}
                        title={interfaceCopy('选择立即发出或排队')}
                        disabled={draftActionsDisabled || Boolean(execution?.append?.disabled)}
                      >
                        {dispatching ? (
                          <LoaderCircle className="agent-home-spin" size={14} aria-hidden />
                        ) : (
                          <ChevronsUpDown size={14} aria-hidden />
                        )}
                      </Button>
                    </Popover>
                    <Button
                      htmlType="button"
                      aria-label={interfaceCopy('编辑候选消息')}
                      title={interfaceCopy('回到输入框继续编辑')}
                      disabled={draftActionsDisabled}
                      onClick={() => editComposerDraft(item.id)}
                    >
                      <Pencil size={14} aria-hidden />
                    </Button>
                    <ConfirmActionButton
                      aria-label={interfaceCopy('删除候选消息')}
                      title={interfaceCopy('从候选队列删除')}
                      disabled={dispatching}
                      confirmTitle={interfaceCopy('删除这条候选消息？')}
                      confirmContent={interfaceCopy(
                        '删除后无法恢复，此操作不会中断正在运行的任务。'
                      )}
                      onConfirm={() => removeComposerDraft(item.id)}
                      icon={<Trash2 size={14} aria-hidden />}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {projectHeaderSlot && projectHeaderControl
        ? createPortal(projectHeaderControl, projectHeaderSlot)
        : null}
      {visibleAlert || contextControls ? (
        <div
          className="agent-input-composer-context-bar"
          role={contextControls ? 'group' : undefined}
          aria-label={contextControls ? interfaceCopy('会话上下文') : undefined}
        >
          {contextControls}
          {visibleAlert ? (
            <ComposerAlertBar
              inline
              title={visibleAlert.message}
              message={visibleAlert.message}
              actionLabel={visibleAlert.actionLabel}
              onAction={visibleAlert.onAction}
              onDismiss={() => {
                if (visibleAlert.onDismiss) visibleAlert.onDismiss();
                else setDismissedAlertKey(visibleAlert.key);
              }}
            />
          ) : null}
        </div>
      ) : null}
      {attachedTop ? <div className="agent-input-composer-attached">{attachedTop}</div> : null}
      <AgentComposer
        ariaLabel={ariaLabel}
        className={`agent-home-composer-host${attachedTop ? ' is-attached' : ''}`}
        density={density}
        surfaceClassName={`agent-home-composer${surfaceClassName ? ` ${surfaceClassName}` : ''}`}
      >
        {connection ? (
          <span
            className={`agent-home-ws-status is-${connection.status}`}
            role="status"
            aria-label={interfaceCopy('实时连接：{{v0}}', { v0: connection.label })}
            title={`WebSocket：${connection.label}`}
          />
        ) : null}
        {interactionContent != null ? (
          interactionContent
        ) : (
          <>
            <AgentComposerInput
              ref={composerInputRef}
              onFocus={() => {
                if (mobilePanel) setPlusMenuOpen(false);
                setMobileEditing(true);
              }}
              inputAriaLabel={inputAriaLabel}
              disabled={inputDisabled}
              maxRows={mobile ? (mobileHome && mobileExpanded ? 4 : 1) : 8}
              minRows={1}
              placeholder={placeholder}
              submitOnEnter={false}
              value={value}
              wrapperClassName="agent-home-composer-input-stack"
              inlineTags={inlineTokens}
              before={
                <div className="agent-home-input-context">
                  {pluginControl?.summary}
                  {inputContext}
                  {visibleRuntimeMode ||
                  chromeCapabilities.length ||
                  contentReferences.length ||
                  messageReferences.length ||
                  attachments.length ? (
                    <>
                      {chromeCapabilities.length || visibleRuntimeMode ? (
                        <div
                          className="agent-home-composer-context"
                          aria-label={interfaceCopy('本轮使用的能力')}
                        >
                          {chromeCapabilities.map(({ group, item, members }) => {
                            const GroupIcon = group.icon;
                            return (
                              <span
                                key={`${group.id}:${item.id}`}
                                className="agent-home-composer-mode agent-home-composer-capability"
                                data-warning={item.warning ? 'true' : undefined}
                                title={item.warning ?? item.description ?? item.name}
                              >
                                <GroupIcon size={13} aria-hidden />
                                <span className="agent-home-composer-mode-label">
                                  {group.label}
                                </span>
                                <EnterpriseResourceMark
                                  enterprise={item.enterpriseProvided === true}
                                />
                                <span className="agent-home-composer-mode-name">{item.name}</span>
                                <button
                                  type="button"
                                  className="agent-home-composer-mode-remove"
                                  aria-label={interfaceCopy('移除{{v0}} {{v1}}', {
                                    v0: group.label,
                                    v1: item.name
                                  })}
                                  disabled={inputDisabled}
                                  onClick={() =>
                                    members.forEach((member) => group.onToggle(member, false))
                                  }
                                >
                                  <X size={12} aria-hidden />
                                </button>
                              </span>
                            );
                          })}
                          {visibleRuntimeMode ? (
                            <StatusNotice
                              as="span"
                              tone="info"
                              className="agent-home-composer-mode"
                              role="status"
                              aria-label={interfaceCopy('已选执行机制')}
                              title={visibleRuntimeMode.mechanism.idea}
                            >
                              <WandSparkles size={13} aria-hidden />
                              <span className="agent-home-composer-mode-label">
                                {interfaceCopy('机制')}
                              </span>
                              <span className="agent-home-composer-mode-name">
                                {visibleRuntimeMode.name}
                              </span>
                              {runtimeModes?.onReset ? (
                                <button
                                  type="button"
                                  className="agent-home-composer-mode-remove"
                                  aria-label={interfaceCopy('移除执行机制 {{v0}}，使用默认机制', {
                                    v0: visibleRuntimeMode.name
                                  })}
                                  title={interfaceCopy('使用默认机制')}
                                  onClick={runtimeModes.onReset}
                                >
                                  <X size={12} aria-hidden />
                                </button>
                              ) : null}
                            </StatusNotice>
                          ) : null}
                        </div>
                      ) : null}
                      {contentReferences.length ? (
                        <section
                          className="agent-home-content-references"
                          aria-label={interfaceCopy('已引用文件内容')}
                        >
                          <header className="agent-home-content-references-summary">
                            <span>
                              <FileText size={13} aria-hidden />
                              {interfaceCopy('文件内容')}
                            </span>
                            <small>
                              {contentReferences.length} {interfaceCopy(' 个引用')}
                            </small>
                          </header>
                          {contentReferences.map((reference, referenceIndex) => {
                            const expanded = expandedContentReferenceId === reference.id;
                            const sequence = referenceIndex + 1;
                            return (
                              <article
                                key={reference.id}
                                className={expanded ? 'is-expanded' : undefined}
                                aria-label={interfaceCopy('文件内容引用 {{v0}}：{{v1}}', {
                                  v0: sequence,
                                  v1: reference.location
                                })}
                              >
                                <header>
                                  <button
                                    type="button"
                                    className="agent-home-content-reference-location"
                                    aria-label={interfaceCopy('{{v0}}引用 {{v1}}：{{v2}}', {
                                      v0: expanded
                                        ? interfaceCopy('收起并定位')
                                        : interfaceCopy('展开并定位'),
                                      v1: sequence,
                                      v2: reference.location
                                    })}
                                    aria-expanded={expanded}
                                    onClick={() => {
                                      setExpandedContentReferenceId((current) =>
                                        current === reference.id ? undefined : reference.id
                                      );
                                      onContentReferenceSelect?.(reference);
                                    }}
                                  >
                                    <span className="agent-home-content-reference-sequence">
                                      {sequence}
                                    </span>
                                    <span>
                                      <strong>{reference.title}</strong>
                                      <small>{reference.location}</small>
                                      <small>
                                        {reference.items.length
                                          ? interfaceCopy('{{v0}} 条批注', {
                                              v0: reference.items.length
                                            })
                                          : interfaceCopy('仅引用范围')}
                                        {reference.detail ? ` · ${reference.detail}` : ''}
                                      </small>
                                    </span>
                                    {expanded ? (
                                      <ChevronUp size={14} aria-hidden />
                                    ) : (
                                      <ChevronDown size={14} aria-hidden />
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    className="agent-home-content-reference-remove"
                                    aria-label={interfaceCopy('移除文件内容引用 {{v0}}', {
                                      v0: sequence
                                    })}
                                    onClick={() => onContentReferenceRemove?.(reference)}
                                  >
                                    <X size={14} aria-hidden />
                                  </button>
                                </header>
                                {expanded && reference.items.length ? (
                                  <div className="agent-home-content-reference-items">
                                    {reference.items.map((item, index) => (
                                      <div key={item.id}>
                                        <textarea
                                          aria-label={interfaceCopy(
                                            '编辑引用 {{v0}} 的批注 {{v1}}',
                                            { v0: sequence, v1: index + 1 }
                                          )}
                                          rows={1}
                                          maxLength={1000}
                                          value={item.text}
                                          onChange={(event) =>
                                            onContentReferenceItemChange?.(
                                              reference,
                                              item.id,
                                              event.target.value
                                            )
                                          }
                                          onBlur={(event) =>
                                            onContentReferenceItemCommit?.(
                                              reference,
                                              item.id,
                                              event.currentTarget.value
                                            )
                                          }
                                        />
                                        <button
                                          type="button"
                                          aria-label={interfaceCopy(
                                            '移除引用 {{v0}} 的批注 {{v1}}',
                                            { v0: sequence, v1: index + 1 }
                                          )}
                                          onClick={() =>
                                            onContentReferenceItemRemove?.(reference, item.id)
                                          }
                                        >
                                          <X size={12} aria-hidden />
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                ) : expanded ? (
                                  <small className="agent-home-content-reference-empty">
                                    {interfaceCopy('未引用批注，可在下方继续描述修改要求')}
                                  </small>
                                ) : null}
                              </article>
                            );
                          })}
                        </section>
                      ) : null}
                      {messageReferences.length ? (
                        <div
                          className="agent-home-message-references"
                          aria-label={interfaceCopy('已引用消息')}
                        >
                          <header>
                            <AtSign size={14} aria-hidden />
                            <strong>{interfaceCopy('引用上下文')}</strong>
                            <small>
                              {messageReferences.length} {interfaceCopy(' 条')}
                            </small>
                          </header>
                          <div>
                            {messageReferences.map((reference) => (
                              <button
                                key={reference.id}
                                type="button"
                                aria-label={interfaceCopy('移除引用 {{v0}}：{{v1}}', {
                                  v0: reference.author,
                                  v1: messageReferencePreview(reference.content)
                                })}
                                onClick={() => onMessageReferenceRemove?.(reference)}
                              >
                                <span>{reference.author}</span>
                                <small>{messageReferencePreview(reference.content)}</small>
                                <i aria-hidden>×</i>
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}
                      {attachments.length ? (
                        <ComposerAttachmentList
                          attachments={attachments}
                          variant={
                            mobileHome ? 'mobile' : actionLayout === 'single' ? 'reference' : 'tile'
                          }
                          onReplace={
                            enabled.files && onFilesSelected && onAttachmentRemove && !mediaDisabled
                              ? replaceAttachment
                              : undefined
                          }
                          onAttachmentPreview={onAttachmentPreview}
                          onAttachmentRemove={onAttachmentRemove}
                        />
                      ) : null}
                    </>
                  ) : null}
                </div>
              }
              onClick={rememberComposerCaret}
              onKeyDown={handleComposerKeyDown}
              onKeyUp={rememberComposerCaret}
              onSelect={rememberComposerCaret}
              onValueChange={(next) => {
                setPlusMenuOpen(false);
                caretRef.current = composerInputRef.current?.selectionStart ?? next.length;
                removeDeletedInlineSelections(next);
                onValueChange(next);
              }}
            />
            {composerPaletteKind && !mobilePanel ? (
              <ComposerPalettePortal>
                <div
                  ref={paletteRef}
                  onKeyDown={(event) => {
                    if ((!shortcutPanelOpen && !folderPalette) || event.defaultPrevented) return;
                    // 级联 Esc 兜底：焦点不在文件夹行内（例如停在附件行）时，
                    // Esc 先只关子菜单并把焦点还给节点，再一次 Esc 才关整个面板。
                    if (addMenu && cascadeFolder && event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      setCascadeFolder(null);
                      paletteRef.current
                        ?.querySelector<HTMLButtonElement>(
                          '.agent-home-palette-cascade-item > button[aria-expanded="true"]'
                        )
                        ?.focus();
                      return;
                    }
                    if (
                      event.key === 'ArrowRight' &&
                      event.target instanceof HTMLButtonElement &&
                      event.target.getAttribute('aria-haspopup')
                    ) {
                      event.preventDefault();
                      event.target.click();
                      return;
                    }
                    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                    const buttons = [
                      ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                        'button:not(:disabled)'
                      )
                    ];
                    if (!buttons.length) return;
                    event.preventDefault();
                    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
                    const next =
                      event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? buttons.length - 1
                          : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) %
                            buttons.length;
                    buttons[next]?.focus();
                  }}
                  onMouseDown={(event) => {
                    if (
                      mobile &&
                      plusMenuOpen &&
                      document.activeElement === composerInputRef.current
                    )
                      event.preventDefault();
                  }}
                  className={`agent-home-composer-palette${shortcutPanelOpen ? ' is-cascade' : ''}${addMenu ? ' is-add' : ''}${mobile && plusMenuOpen ? ' is-mobile-add' : ''}`}
                  role="listbox"
                  aria-label={
                    composerPaletteKind === 'plus'
                      ? interfaceCopy('添加内容')
                      : composerPaletteKind === 'mention'
                        ? folderPalette
                          ? interfaceCopy('引用上下文')
                          : interfaceCopy(pluginPalette ? '选择插件或智能体' : '选择智能体')
                        : composerPaletteKind === 'skill'
                          ? interfaceCopy('选择技能')
                          : interfaceCopy('选择快捷指令')
                  }
                >
                  {folderPalette ? (
                    <header>
                      <strong>@ {interfaceCopy('引用上下文')}</strong>
                    </header>
                  ) : composerPaletteKind === 'mention' ? (
                    <header>
                      <strong>
                        {interfaceCopy(pluginPalette ? '@ 选择插件' : '@ 指定智能体')}
                      </strong>
                      <span>
                        {interfaceCopy(
                          pluginPalette
                            ? '选好后继续输入需求，发送时使用'
                            : '将请求交给明确的执行者'
                        )}
                      </span>
                    </header>
                  ) : null}
                  {addMenu ? (
                    <header>
                      <strong>{interfaceCopy('添加')}</strong>
                    </header>
                  ) : null}
                  {folderOptions.length > 0 && (
                    <section
                      className="agent-home-palette-groups"
                      aria-label={interfaceCopy('文件夹')}
                    >
                      <h3>{interfaceCopy('文件夹')}</h3>
                      <div className="agent-home-palette-options">
                        {folderOptions.map((path) => (
                          <ComposerPaletteOption
                            key={path}
                            icon={FolderOpen}
                            name={path.split(/[/\\]/).at(-1) || path}
                            description={path}
                            disabled={inputDisabled}
                            onSelect={() =>
                              applyComposerToken(path.includes('`') ? `"${path}"` : `\`${path}\``)
                            }
                          />
                        ))}
                      </div>
                    </section>
                  )}
                  {showPluginSection && (
                    <section
                      className="agent-home-palette-groups"
                      aria-label={interfaceCopy('插件')}
                    >
                      <h3>{interfaceCopy('插件')}</h3>
                      {pluginPalette.loading ? (
                        <ContentState
                          busy
                          title={interfaceCopy('正在读取插件…')}
                          className="agent-home-palette-empty"
                        />
                      ) : pluginPalette.error ? (
                        <StatusNotice as="div" tone="error" role="alert">
                          <p className="agent-home-palette-empty">{pluginPalette.error}</p>
                          <ComposerPaletteOption
                            icon={RotateCcw}
                            name={interfaceCopy('重试读取插件')}
                            description=""
                            onSelect={pluginPalette.onRetry}
                          />
                        </StatusNotice>
                      ) : pluginOptions.length ? (
                        <div className="agent-home-palette-options">
                          {(normalizedTriggerQuery ? pluginOptions : pluginOptions.slice(0, 6)).map(
                            (option) => (
                              <ComposerPaletteOption
                                key={option.id}
                                icon={AppWindow}
                                name={option.name}
                                description={option.description}
                                selected={option.selected}
                                checkable
                                disabled={
                                  inputDisabled || pluginControl?.disabled || option.disabled
                                }
                                onSelect={() => {
                                  option.onSelect();
                                  dismissComposerTrigger();
                                }}
                              />
                            )
                          )}
                        </div>
                      ) : (
                        <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
                          {interfaceCopy(
                            normalizedTriggerQuery
                              ? '没有匹配的插件功能'
                              : '暂无可用插件，请在插件目录安装并连接。'
                          )}
                        </StatusNotice>
                      )}
                    </section>
                  )}
                  {mobile && plusMenuOpen ? (
                    <MobileComposerMenu actions={mobileAddActions} />
                  ) : composerPaletteKind === 'mention' ? (
                    mentionSuggestions.length ? (
                      <div
                        className={`agent-home-palette-options${folderPalette ? ' agent-home-palette-groups' : ''}`}
                      >
                        {folderPalette && <h3>{interfaceCopy('智能体')}</h3>}
                        {mentionSuggestions.map((agent) => (
                          <ComposerAgentOption
                            key={agent.installationId ?? agent.id}
                            agent={agent}
                            selected={selectedParticipants.some(
                              (item) => item.kind === 'agent' && sameAgentSelection(item, agent)
                            )}
                            onSelect={() => selectMention(agent)}
                          />
                        ))}
                      </div>
                    ) : !showPluginSection && !folderOptions.length ? (
                      <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
                        {interfaceCopy(folderPalette ? '没有匹配的结果' : '没有匹配的智能体')}
                      </StatusNotice>
                    ) : null
                  ) : composerPaletteKind === 'skill' ? (
                    <div className="agent-home-palette-groups">
                      {capabilitySections.length || quickSkillSection ? (
                        <>
                          {capabilitySections}
                          {quickSkillSection}
                        </>
                      ) : (
                        <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
                          {interfaceCopy(
                            normalizedTriggerQuery ? '没有匹配的{{v0}}' : '暂无可用的{{v0}}',
                            { v0: interfaceCopy('技能') }
                          )}
                        </StatusNotice>
                      )}
                    </div>
                  ) : addMenu ? (
                    <>
                      {fileOptionVisible || visibleExtensionActions.length ? (
                        <div className="agent-home-palette-groups agent-home-palette-add-lead">
                          <div className="agent-home-palette-options compact">
                            {attachmentOptions}
                            {extensionOptions}
                          </div>
                        </div>
                      ) : null}
                      {cascadeFolders.length ? (
                        <ComposerCascadeFolders
                          baseId={cascadeBaseId}
                          folders={cascadeFolders}
                          openId={cascadeFolder}
                          onOpenChange={setCascadeFolder}
                        />
                      ) : null}
                      <div className="agent-home-palette-groups agent-home-palette-add-tail">
                        {paletteTail}
                      </div>
                    </>
                  ) : (
                    <div className="agent-home-palette-groups">
                      {visibleExtensionActions.length ? (
                        <div className="agent-home-palette-options compact">{extensionOptions}</div>
                      ) : null}
                      {fileOptionVisible ? (
                        <section aria-label={interfaceCopy('附件')}>
                          <div className="agent-home-palette-options compact">
                            {attachmentOptions}
                          </div>
                        </section>
                      ) : null}
                      {commandSuggestions.length ? (
                        <section aria-label={interfaceCopy('指令')}>
                          <h3>{interfaceCopy('指令')}</h3>
                          <div className="agent-home-palette-options compact">
                            {commandSuggestions.map((command) => (
                              <ComposerPaletteOption
                                key={command.id}
                                icon={command.icon ?? TerminalSquare}
                                mark={
                                  command.packageIcon && (
                                    <CapabilityCatalogMark
                                      category="plugins"
                                      src={command.packageIcon}
                                      size={20}
                                    />
                                  )
                                }
                                selected={command.selected}
                                checkable={command.selected !== undefined}
                                name={
                                  command.pending
                                    ? command.pendingName || command.name
                                    : command.name
                                }
                                description={composerHostCommandDescription(command)}
                                disabled={command.disabled || command.pending}
                                onSelect={() => selectComposerCommand(command)}
                              />
                            ))}
                          </div>
                        </section>
                      ) : null}
                      {paletteTail}
                      {noCommandMatches && (
                        <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
                          {interfaceCopy('没有匹配的结果')}
                        </StatusNotice>
                      )}
                    </div>
                  )}
                </div>
              </ComposerPalettePortal>
            ) : null}
            {loadingAgentMention && (
              <ContentState
                busy
                title={interfaceCopy('正在加载智能体，请稍候…')}
                className="agent-home-mention-loading"
              />
            )}
            {mobileExpanded && hasMobileOptions ? (
              <div
                className="agent-home-mobile-options"
                role="group"
                aria-label={interfaceCopy('输入选项')}
              >
                {taskModeSelection}
                {composerSettingsControls}
                {composerStartControls}
                {mobileExecutionControls}
                {mobileHome ? usageMeter : null}
              </div>
            ) : null}
            <AgentComposerToolbar
              className="agent-home-composer-actions"
              start={
                mobile ? (
                  plusControl
                ) : (
                  <>
                    {composerStartControls}
                    {settingsPlacement === 'start' ? composerSettingsControls : null}
                  </>
                )
              }
              end={
                <>
                  {unavailableSelectedAgent && (
                    <Button
                      type="text"
                      title={unavailableSelectedAgent.description}
                      onClick={() =>
                        unavailableSelectedAgent.onUnavailable
                          ? unavailableSelectedAgent.onUnavailable()
                          : setAgentHelpOpen(true)
                      }
                    >
                      {unavailableSelectedAgent.actionLabel ??
                        interfaceCopy('查看 {{v0}} 状态', { v0: unavailableSelectedAgent.name })}
                    </Button>
                  )}
                  {mobile || settingsPlacement === 'start' ? null : composerSettingsControls}
                  {mobile && !mobileHome ? usageMeter : null}
                  <MobileComposerPrimaryActionContext
                    value={
                      mobileHome &&
                      !inputDisabled &&
                      !hasComposerContent &&
                      !execution?.busy &&
                      !submitPending
                    }
                  >
                    {composerPluginActions}
                  </MobileComposerPrimaryActionContext>
                  {mobile ? mobileSubmitControl : composerSubmitControls}
                </>
              }
            />
            {enabled.files && onFilesSelected ? (
              <>
                {mobile && !nativeCapture ? (
                  <>
                    <input
                      ref={cameraInputRef}
                      hidden
                      type="file"
                      accept="image/*"
                      capture="environment"
                      tabIndex={-1}
                      onChange={(event) => {
                        if (event.currentTarget.files)
                          acceptComposerFiles(Array.from(event.currentTarget.files));
                        event.currentTarget.value = '';
                      }}
                    />
                    <input
                      ref={photoInputRef}
                      hidden
                      type="file"
                      accept="image/*,video/*"
                      multiple
                      tabIndex={-1}
                      onChange={(event) => {
                        if (event.currentTarget.files)
                          acceptComposerFiles(Array.from(event.currentTarget.files));
                        event.currentTarget.value = '';
                      }}
                    />
                  </>
                ) : null}
                <input
                  ref={fileInputRef}
                  hidden
                  type="file"
                  multiple
                  accept={AGENT_COMPOSER_FILE_ACCEPT}
                  tabIndex={-1}
                  onChange={(event) => {
                    const input = event.currentTarget;
                    const replace = replaceFileId.current;
                    replaceFileId.current = null;
                    if (input.files?.length) {
                      if (
                        replace &&
                        attachments.some(
                          (item) => item.localId === replace && item.state === 'error'
                        )
                      )
                        onAttachmentRemove?.(replace);
                      acceptComposerFiles(Array.from(input.files));
                    }
                    input.value = '';
                  }}
                />
              </>
            ) : null}
          </>
        )}
      </AgentComposer>
      {mobilePanel && <MobileComposerMenu panelRef={paletteRef} actions={mobileAddActions} />}
    </div>
  );
  return <BorderlessButtons value>{composer}</BorderlessButtons>;
}

function ComposerAgentOption({
  agent,
  selected,
  onSelect
}: {
  agent: AgentInputComposerAgent;
  selected: boolean;
  onSelect: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const option = (
    <ComposerPaletteOption
      icon={Bot}
      name={agent.name}
      iconUrl={agent.iconUrl}
      badge={agent.badge}
      tags={agent.tags}
      enterpriseProvided={agent.enterpriseProvided}
      description={agent.description ?? interfaceCopy('指定此智能体完成请求')}
      disabled={agent.disabled}
      selected={selected}
      onSelect={onSelect}
    />
  );
  return agent.disabled && agent.onUnavailable ? (
    <div className="agent-home-unavailable-agent">
      {option}
      <button
        type="button"
        aria-label={
          agent.actionLabel === interfaceCopy('连接') || agent.actionLabel === interfaceCopy('授权')
            ? `${agent.actionLabel} ${agent.name}`
            : undefined
        }
        onClick={agent.onUnavailable}
      >
        {agent.actionLabel ?? interfaceCopy('查看启用条件')}
      </button>
    </div>
  ) : (
    option
  );
}

function ComposerPaletteOption({
  enterpriseProvided = false,
  checkable = false,
  description,
  disabled = false,
  icon: Icon,
  iconUrl,
  mark,
  badge,
  tags,
  name,
  selected = false,
  title,
  onSelect
}: {
  enterpriseProvided?: boolean;
  checkable?: boolean;
  description: string;
  disabled?: boolean;
  icon: LucideIcon;
  iconUrl?: string | undefined;
  mark?: ReactNode;
  badge?: string | undefined;
  tags?: readonly string[] | undefined;
  name: string;
  selected?: boolean;
  title?: string;
  onSelect: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      className={`agent-home-palette-option${checkable ? ' is-checkable' : ''}`}
      disabled={disabled}
      title={title}
      onClick={onSelect}
    >
      {mark ??
        (iconUrl ? (
          <img src={iconUrl} alt="" width={20} height={20} />
        ) : (
          <Icon size={17} aria-hidden />
        ))}
      <span className="agent-home-palette-option-copy">
        <span className="agent-home-palette-option-heading">
          <b>{name}</b>
          {badge && <span className="agent-home-palette-option-tag">{badge}</span>}
          {tags?.map((tag) => (
            <span key={tag} className="agent-home-palette-option-tag">
              {tag}
            </span>
          ))}
        </span>
        {description ? <small title={description}>{description}</small> : null}
      </span>
      <EnterpriseResourceMark enterprise={enterpriseProvided} />
      {checkable ? (
        <span className="agent-home-palette-check" aria-hidden>
          {selected ? <Check size={13} /> : null}
        </span>
      ) : null}
    </button>
  );
}

/**
 * `+` 面板级联菜单的一个文件夹：节点行 + 绝对定位的子项浮层（不 portal，随 palette 关闭）。
 * 级联列表自身是定位祖先：浮层与它等高、无缝贴边；中间不得插入滚动容器，否则浮层被裁。
 */
interface ComposerCascadeFolder {
  id: 'plugins' | 'skills' | 'commands' | 'agents';
  icon: LucideIcon;
  label: string;
  /** undefined（加载中）与 0 都不显示计数徽章。 */
  count?: number;
  /** 目录读取失败：徽章显示 muted 的「!」。 */
  error?: boolean;
  disabled?: boolean;
  content: ReactNode;
}

/**
 * hover intent：开 120ms、关宽限 150ms；is-open 状态由 hover 与键盘共享同一 DOM。
 * 浮层是 cascade item 的 absolute 子元素（在 paletteRef 内），外点关闭判定不受影响；
 * item 不定位，浮层的包含块是级联列表（等高与贴边均相对它）。
 */
function ComposerCascadeFolders({
  baseId,
  folders,
  openId,
  onOpenChange
}: {
  baseId: string;
  folders: readonly ComposerCascadeFolder[];
  openId: 'plugins' | 'skills' | 'commands' | 'agents' | null;
  onOpenChange: (folder: 'plugins' | 'skills' | 'commands' | 'agents' | null) => void;
}) {
  const openTimer = useRef<number | undefined>(undefined);
  const closeTimer = useRef<number | undefined>(undefined);
  const keyboardOpen = useRef(false);
  const itemRefs = useRef(new Map<string, HTMLDivElement>());
  const flyoutRefs = useRef(new Map<string, HTMLDivElement>());
  const clearTimers = useCallback(() => {
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
  }, []);
  useEffect(() => clearTimers, [clearTimers]);
  // 键盘展开把焦点送进浮层首项；hover 展开不抢焦点。
  useEffect(() => {
    if (!openId || !keyboardOpen.current) return;
    keyboardOpen.current = false;
    flyoutRefs.current
      .get(openId)
      ?.querySelector<HTMLButtonElement>('button:not(:disabled)')
      ?.focus();
  }, [openId]);
  function focusFolderTrigger(id: string) {
    itemRefs.current.get(id)?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }
  function handleItemKeyDown(event: KeyboardEvent<HTMLDivElement>, id: string) {
    if (event.key === 'Escape' && openId === id) {
      event.preventDefault();
      event.stopPropagation();
      clearTimers();
      onOpenChange(null);
      focusFolderTrigger(id);
      return;
    }
    if (
      event.key === 'ArrowLeft' &&
      openId === id &&
      flyoutRefs.current.get(id)?.contains(document.activeElement)
    ) {
      event.preventDefault();
      event.stopPropagation();
      // 回到父节点并保持子菜单展开。
      focusFolderTrigger(id);
    }
  }
  return (
    <div className="agent-home-palette-cascade">
      {folders.map((folder) => {
        const open = openId === folder.id;
        const badge = folder.error ? '!' : folder.count || '';
        return (
          <div
            key={folder.id}
            ref={(node) => {
              if (node) itemRefs.current.set(folder.id, node);
              else itemRefs.current.delete(folder.id);
            }}
            className={`agent-home-palette-cascade-item${open ? ' is-open' : ''}`}
            onMouseLeave={() => {
              clearTimers();
              closeTimer.current = window.setTimeout(() => onOpenChange(null), 150);
            }}
            onKeyDown={(event) => handleItemKeyDown(event, folder.id)}
          >
            <button
              type="button"
              id={`${baseId}-${folder.id}-trigger`}
              aria-haspopup="listbox"
              aria-expanded={open}
              aria-controls={open ? `${baseId}-${folder.id}-list` : undefined}
              disabled={folder.disabled}
              onMouseEnter={() => {
                clearTimers();
                if (!open)
                  openTimer.current = window.setTimeout(() => onOpenChange(folder.id), 120);
              }}
              onClick={(event) => {
                clearTimers();
                // 鼠标点击 detail >= 1；键盘 Enter/Space 与程序化 click() 的 detail 为 0/缺失。
                keyboardOpen.current = !(event.detail > 0);
                onOpenChange(open ? null : folder.id);
              }}
            >
              <folder.icon size={17} aria-hidden />
              <span>
                <b>{folder.label}</b>
                {badge ? (
                  <span
                    className={`agent-home-palette-count${folder.error ? ' is-error' : ''}`}
                    aria-label={
                      folder.error ? undefined : interfaceCopy('{{v0}} 项', { v0: folder.count })
                    }
                  >
                    {badge}
                  </span>
                ) : null}
              </span>
              <ChevronRight className="agent-home-palette-cascade-chevron" size={14} aria-hidden />
            </button>
            {open ? (
              <div
                id={`${baseId}-${folder.id}-list`}
                ref={(node) => {
                  if (node) flyoutRefs.current.set(folder.id, node);
                  else flyoutRefs.current.delete(folder.id);
                }}
                role="listbox"
                aria-label={folder.label}
                className="agent-home-palette-flyout"
              >
                {folder.content}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function capabilityPickable(
  group: AgentInputComposerCapabilityGroup,
  item: AgentInputComposerCapabilityItem
) {
  if (item.selected) return true;
  if (item.disabled || group.disabledReason) return false;
  const selected = group.items.filter((candidate) => candidate.selected).length;
  return group.limit === undefined || selected < group.limit;
}

function ComposerCapabilityList({
  group,
  matches = group.items,
  onPick
}: {
  group: AgentInputComposerCapabilityGroup;
  matches?: readonly AgentInputComposerCapabilityItem[];
  onPick: (item: AgentInputComposerCapabilityItem) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const sections: Array<{ title?: string; items: AgentInputComposerCapabilityItem[] }> = [];
  for (const item of matches) {
    const section = sections.find((entry) => entry.title === item.group);
    if (section) section.items.push(item);
    else sections.push({ title: item.group, items: [item] });
  }
  const selectedCount = group.items.filter((item) => item.selected).length;
  const full = group.limit !== undefined && selectedCount >= group.limit;
  return (
    <>
      {group.disabledReason ? (
        <StatusNotice as="p" tone="warning" className="agent-home-palette-note" role="note">
          {group.disabledReason}
        </StatusNotice>
      ) : null}
      {group.error ? (
        <StatusNotice as="p" tone="error" className="agent-home-palette-empty" role="alert">
          {group.error}
          {group.onReload ? (
            <button type="button" className="agent-home-palette-retry" onClick={group.onReload}>
              {interfaceCopy('重试')}
            </button>
          ) : null}
        </StatusNotice>
      ) : null}
      {group.loading && !matches.length ? (
        <ContentState
          busy
          title={interfaceCopy('正在加载…')}
          className="agent-home-palette-empty"
        />
      ) : !matches.length && !group.error ? (
        <StatusNotice as="p" tone="neutral" className="agent-home-palette-empty">
          {group.emptyText ?? interfaceCopy('暂无可用的{{v0}}', { v0: group.label })}
        </StatusNotice>
      ) : (
        sections.map((section) => (
          <div
            key={section.title ?? ''}
            className="agent-home-palette-options compact"
            role="group"
            aria-label={section.title ?? group.label}
          >
            {section.title && sections.length > 1 ? <h4>{section.title}</h4> : null}
            {section.items.map((item) => (
              <ComposerPaletteOption
                key={item.id}
                checkable
                enterpriseProvided={item.enterpriseProvided}
                icon={group.icon}
                mark={
                  group.id === 'skill' ? (
                    <CapabilityCatalogMark category="skills" src={item.icon} size={20} />
                  ) : undefined
                }
                name={item.name}
                description={item.warning ?? item.description ?? ''}
                selected={item.selected}
                disabled={!capabilityPickable(group, item)}
                title={
                  full && !item.selected
                    ? interfaceCopy('最多选择 {{v0}} 项{{v1}}', {
                        v0: group.limit,
                        v1: group.label
                      })
                    : undefined
                }
                onSelect={() => onPick(item)}
              />
            ))}
          </div>
        ))
      )}
    </>
  );
}

function ModelBrandMark({
  label,
  logoCandidates,
  system = false
}: {
  label: string;
  logoCandidates: string[];
  system?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (system) {
    return (
      <span className="agent-home-model-option-logo system" aria-hidden>
        <Sparkles size={16} />
      </span>
    );
  }

  return (
    <BrandLogoAvatar
      logo={resolveModelProviderLogo(...logoCandidates)}
      label={label}
      className="agent-home-model-option-logo"
      imgClassName="agent-home-model-option-logo-img"
      fallbackClassName="agent-home-model-option-logo-fallback"
    />
  );
}

function matchesComposerQuery(query: string, ...parts: Array<string | undefined>) {
  if (!query) return true;
  return parts
    .filter((part): part is string => Boolean(part))
    .join(' ')
    .toLocaleLowerCase()
    .includes(query);
}

function findComposerTrigger(
  value: string,
  caret = value.length,
  commands: readonly AgentInputComposerCommand[] = [],
  folderMentions: readonly string[] = []
): ComposerTrigger | undefined {
  const beforeCaret = value.slice(0, caret);
  const match = beforeCaret.match(/(^|\s)([@/+$])([^\s@/+]*)$/u);
  if (!match || match.index === undefined) {
    const folder = folderMentions.length ? beforeCaret.match(/(^|\s)@([^\n@]+)$/u) : null;
    if (
      folder?.index !== undefined &&
      folderMentions.some((path) => matchesComposerQuery(folder[2].toLocaleLowerCase(), path))
    )
      return {
        kind: 'mention',
        query: folder[2],
        start: folder.index + folder[1].length,
        end: caret
      };
    // Command names may contain spaces. Keep recognized names
    // open, so text following an inserted /command remains an ordinary requirement.
    const named = beforeCaret.match(/(^|\s)\/([^\n/@+]+)$/u);
    if (
      !named ||
      named.index === undefined ||
      !commands.some((option) =>
        [option.name, option.searchText ?? ''].some((name) =>
          name.toLocaleLowerCase().includes(named[2].toLocaleLowerCase())
        )
      )
    )
      return undefined;
    return { kind: 'slash', query: named[2], start: named.index + named[1].length, end: caret };
  }
  const prefixLength = match[1].length;
  return {
    kind:
      match[2] === '@'
        ? 'mention'
        : match[2] === '/'
          ? 'slash'
          : match[2] === '$'
            ? 'skill'
            : 'plus',
    query: match[3],
    start: match.index + prefixLength,
    end: caret
  };
}

function messageReferencePreview(content: string): string {
  const normalized = content.replace(/\s+/gu, ' ').trim();
  const characters = Array.from(normalized);
  return characters.length > 28 ? `${characters.slice(0, 28).join('')}…` : normalized;
}

function truncateAttachmentName(name: string): string {
  const characters = Array.from(name);
  return characters.length > 15 ? `${characters.slice(0, 15).join('')}…` : name;
}

function ComposerAlertBar({
  inline,
  title,
  message,
  actionLabel,
  onAction,
  onDismiss
}: {
  inline?: boolean;
  title?: string;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}) {
  return (
    <div
      className={inline ? 'keeco-composer-alert is-inline' : 'keeco-composer-alert'}
      role="alert"
      title={title}
    >
      <AlertCircle size={inline ? 14 : 18} aria-hidden />
      <p>{message}</p>
      {actionLabel && onAction ? (
        <button type="button" onClick={onAction}>
          {actionLabel}
        </button>
      ) : null}
      {onDismiss ? (
        <button type="button" aria-label={interfaceCopy('关闭错误提示')} onClick={onDismiss}>
          <X size={inline ? 14 : 20} aria-hidden />
        </button>
      ) : null}
    </div>
  );
}

function ComposerAttachmentList({
  attachments,
  variant = 'tile',
  onAttachmentPreview,
  onReplace,
  onAttachmentRemove
}: {
  attachments: AgentInputComposerAttachment[];
  variant?: 'tile' | 'reference' | 'mobile';
  onReplace?: ((localId: string) => void) | undefined;
  onAttachmentPreview?: (attachment: AgentAttachmentView) => void;
  onAttachmentRemove?: (localId: string) => void;
}) {
  useInterfaceLanguage();
  const [previewing, setPreviewing] = useState<AgentInputComposerAttachment | null>(null);
  const images =
    variant === 'reference'
      ? attachments.filter((item) => isImageComposerAttachment(item.name, item.mediaType))
      : [];

  const previewImage =
    previewing?.previewUrl && isImageComposerAttachment(previewing.name, previewing.mediaType)
      ? previewing.previewUrl
      : undefined;

  function openAttachment(item: AgentInputComposerAttachment) {
    if (item.previewUrl && isImageComposerAttachment(item.name, item.mediaType)) {
      setPreviewing(item);
      return;
    }
    if (item.state === 'ready' && item.attachment) {
      onAttachmentPreview?.(item.attachment);
    }
  }

  const lightbox = (
    <Modal
      open={Boolean(previewImage)}
      title={previewing?.name}
      footer={null}
      centered
      overlaySize="wide"
      className="agent-home-attachment-lightbox"
      onCancel={() => setPreviewing(null)}
    >
      {previewImage ? (
        <img
          src={previewImage}
          alt={previewing?.name || ''}
          className="agent-home-attachment-lightbox-image"
        />
      ) : null}
    </Modal>
  );
  if (variant === 'mobile')
    return (
      <>
        <MobileComposerAttachments
          items={attachments}
          onPreview={openAttachment}
          onRemove={onAttachmentRemove}
          onReplace={onReplace}
        />
        {lightbox}
      </>
    );

  return (
    <>
      <div className="agent-home-attachments" aria-label={interfaceCopy('本轮附件')}>
        {images.length > 0 && (
          <span className="agent-home-image-summary" role="status">
            {images.length === 1
              ? interfaceCopy('1 张图片')
              : interfaceCopy('{{count}} 张图片', { count: images.length })}
            {' · '}
            {formatAttachmentSize(images.reduce((total, image) => total + image.sizeBytes, 0))}
          </span>
        )}
        {attachments.map((item) => {
          const kind = composerAttachmentKind(item.name, item.mediaType);
          const imagePreview =
            item.previewUrl && isImageComposerAttachment(item.name, item.mediaType)
              ? item.previewUrl
              : undefined;
          const Icon = composerAttachmentIcon(kind);
          const canPreview =
            Boolean(imagePreview) || (item.state === 'ready' && Boolean(item.attachment));
          const displayName = truncateAttachmentName(item.name);
          const referenceLabel =
            item.state === 'uploading'
              ? interfaceCopy('{{v0}} · 正在添加', { v0: displayName })
              : item.state === 'error'
                ? interfaceCopy('未能添加 {{v0}}', { v0: displayName })
                : displayName;
          const referenceAccessibleLabel =
            item.state === 'uploading'
              ? interfaceCopy('{{v0}} · 正在添加', { v0: item.name })
              : item.state === 'error'
                ? interfaceCopy('未能添加 {{v0}}', { v0: item.name })
                : item.name;
          const referenceTitle = displayName !== item.name ? item.name : undefined;
          if (variant === 'reference') {
            return (
              <div
                key={item.localId}
                className={`agent-home-attachment is-reference is-${item.state}`}
              >
                <Icon size={16} aria-hidden />
                {canPreview ? (
                  <button
                    type="button"
                    className="agent-home-attachment-name"
                    aria-label={referenceAccessibleLabel}
                    title={referenceTitle}
                    onClick={() => openAttachment(item)}
                  >
                    {referenceLabel}
                  </button>
                ) : (
                  <span
                    className="agent-home-attachment-name"
                    aria-label={referenceAccessibleLabel}
                    title={referenceTitle}
                  >
                    {referenceLabel}
                  </span>
                )}
                <button
                  type="button"
                  className="agent-home-attachment-remove"
                  aria-label={interfaceCopy('移除附件 {{v0}}', { v0: item.name })}
                  disabled={!onAttachmentRemove}
                  onClick={() => onAttachmentRemove?.(item.localId)}
                >
                  <X size={16} aria-hidden />
                </button>
              </div>
            );
          }
          return (
            <div
              key={item.localId}
              className={`agent-home-attachment is-${item.state}${imagePreview ? ' is-image' : ''}`}
              title={item.name}
              aria-label={item.name}
            >
              <div className="agent-home-attachment-surface" aria-hidden>
                {imagePreview ? (
                  <img src={imagePreview} alt="" className="agent-home-attachment-thumb" />
                ) : (
                  <Icon size={18} />
                )}
                {item.state === 'uploading' ? (
                  <span className="agent-home-attachment-progress">
                    <LoaderCircle className="agent-home-spin" size={14} />
                  </span>
                ) : null}
                {item.state === 'error' ? (
                  <span className="agent-home-attachment-progress">
                    <ShieldAlert size={14} />
                  </span>
                ) : null}
              </div>
              <div className="agent-home-attachment-actions">
                {canPreview ? (
                  <button
                    type="button"
                    className="agent-home-attachment-zoom"
                    aria-label={interfaceCopy('放大附件 {{v0}}', { v0: item.name })}
                    onClick={() => openAttachment(item)}
                  >
                    <ZoomIn size={12} aria-hidden />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="agent-home-attachment-remove"
                  aria-label={interfaceCopy('移除附件 {{v0}}', { v0: item.name })}
                  disabled={!onAttachmentRemove}
                  onClick={() => onAttachmentRemove?.(item.localId)}
                >
                  <X size={12} aria-hidden />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {lightbox}
    </>
  );
}

function composerAttachmentIcon(kind: ComposerAttachmentKind): LucideIcon {
  switch (kind) {
    case 'image':
      return FileImage;
    case 'pdf':
    case 'document':
      return FileText;
    case 'spreadsheet':
      return FileSpreadsheet;
    case 'presentation':
      return Presentation;
    case 'code':
      return FileCode;
    case 'data':
      return FileJson;
    default:
      return Paperclip;
  }
}

/** Escape glass cards and application windows that clip or contain overlays. */
function ComposerPalettePortal({ children }: { children: ReactNode }) {
  const mobile = useMobileForm();
  return mobile ? createPortal(children, document.body) : children;
}

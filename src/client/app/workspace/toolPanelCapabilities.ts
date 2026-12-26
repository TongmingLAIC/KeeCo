import type { LucideIcon } from 'lucide-react';
import {
  Bot,
  FileDiff,
  FolderKanban,
  FolderTree,
  GitBranch,
  Globe,
  Layers,
  LibraryBig,
  Monitor,
  NotebookPen,
  Settings,
  Store,
  Target,
  TerminalSquare,
  Users
} from 'lucide-react';

/**
 * Declarative registry of every capability the tool panel's "+" popup can
 * open. `appendable` is the product decision about whether an already-open
 * main tab takes further sub-tabs (containers, settings sections) instead of
 * only being focused again — the popup's per-item state and the session
 * window's open dispatch both read this declaration.
 */
export interface ToolPanelCapability {
  key: string;
  label: string;
  icon: LucideIcon;
  group: 'workspace' | 'surfaces' | 'settings';
  appendable: boolean;
  /** Hidden on the start surface: the capability belongs to a conversation. */
  requiresSession?: boolean;
  /** Gated by the interactionResources availability flag. */
  interactionResource?: boolean;
}

export const TOOL_PANEL_CAPABILITIES: readonly ToolPanelCapability[] = [
  { key: 'files', label: '项目文件', icon: FolderTree, group: 'workspace', appendable: true },
  { key: 'terminal', label: '终端', icon: TerminalSquare, group: 'workspace', appendable: true },
  { key: 'browser', label: '浏览器', icon: Globe, group: 'workspace', appendable: true },
  {
    key: 'computer',
    label: '电脑操作',
    icon: Monitor,
    group: 'workspace',
    appendable: false,
    interactionResource: true
  },
  { key: 'changes', label: '产物与变更', icon: FileDiff, group: 'workspace', appendable: false },
  {
    key: 'goals',
    label: '目标与续行',
    icon: Target,
    group: 'workspace',
    appendable: false,
    requiresSession: true
  },
  {
    key: 'participants',
    label: '参与与权限',
    icon: Users,
    group: 'workspace',
    appendable: false,
    requiresSession: true
  },
  {
    key: 'fork',
    label: '会话分支',
    icon: GitBranch,
    group: 'workspace',
    appendable: false,
    requiresSession: true
  },
  {
    key: 'whiteboard',
    label: '白板',
    icon: NotebookPen,
    group: 'workspace',
    appendable: false
  },
  { key: 'market', label: '能力市场', icon: Store, group: 'surfaces', appendable: false },
  { key: 'agents', label: '智能体', icon: Store, group: 'surfaces', appendable: false },
  { key: 'materials', label: '资料', icon: LibraryBig, group: 'surfaces', appendable: false },
  { key: 'kee', label: 'KeeBot', icon: Bot, group: 'surfaces', appendable: false },
  {
    key: 'project-details',
    label: '项目详情',
    icon: FolderKanban,
    group: 'surfaces',
    appendable: false
  },
  { key: 'settings', label: '设置', icon: Settings, group: 'settings', appendable: true },
  { key: 'settings-models', label: '模型配置', icon: Layers, group: 'settings', appendable: true }
];

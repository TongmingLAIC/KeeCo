import type { ComponentType } from 'react';

/**
 * 统一权限菜单注册表的三个实体（2026-09-30 统一桌面应用设计方案 §8.1）：
 * 桌面功能组（DesktopMenuGroup）→ 大菜单应用（DesktopMenuApplication）→
 * 应用内小菜单页面（ApplicationPage）。桌面、Dock、“更多”面板、菜单搜索、
 * 应用内部左侧菜单和路由归属共用这一份数据；用户排序与固定在授权投影之后
 * 应用，不参与权限判断。
 */

/**
 * 应用范围。`work` 是现有桌面工作应用（文件、知识库等），`tenant` / `platform` /
 * `personal` 是由本注册表管理的管理端大菜单，`system` 保留给系统级快捷入口。
 */
export type ApplicationScope = 'work' | 'tenant' | 'platform' | 'personal' | 'system';

/** 管理端大菜单的范围（工作应用不进入本注册表）。 */
export type ManagementScope = Exclude<ApplicationScope, 'work' | 'system'>;

export interface MenuIconDescriptor {
  glyph: ComponentType<{ size?: number; className?: string }>;
}

export interface ApplicationPage {
  /** Cloud account billing pages are unavailable to a local-only identity. */
  accountOnly?: boolean;
  requiresOrganization?: boolean;
  requiresSharedSpace?: boolean;
  /** 页面稳定 ID，同一应用内唯一，如 `models`。 */
  id: string;
  /** 应用内左侧小菜单名称。 */
  label: string;
  /**
   * 小菜单路由：tenant 应用为 `/tenant` 后缀（空串代表 `/tenant` 本身），
   * platform 应用为 `/center` 后缀，personal 应用为完整路径。
   */
  path: string;
  /** 历史搜索别名，例如“API 网关路由”“模型目录”。 */
  aliases?: string[];
  /**
   * 页面级权限（any-of）。页面可访问需要同时满足应用入口权限与本页权限；
   * 缺省表示只需入口权限。
   */
  permissions?: string[];
  /** 归属本页的详情 / 编辑路由（同样按 scope 前缀解释），不进入左侧菜单。 */
  details?: string[];
}

export interface DesktopMenuApplication {
  /** 稳定 ID，如 `tenant.models-and-providers`。 */
  id: string;
  /** 桌面大菜单名称。 */
  name: string;
  /** 一句话描述，用于面板与搜索摘要。 */
  description: string;
  /** 大菜单级历史搜索别名。 */
  aliases?: string[];
  scope: ManagementScope;
  icon: MenuIconDescriptor;
  /** 应用内小菜单，注册顺序即左侧菜单顺序。 */
  pages: ApplicationPage[];
  /**
   * 应用入口权限（any-of）。tenant 应用统一要求 `workspace.access`；
   * platform 应用的入口权限与其首个页面一致。缺省表示登录即可见。
   */
  entrancePermissions?: string[];
  /** tenant 应用需要租户上下文（当前工作区）。 */
  requiresTenant?: boolean;
  requiresOrganization?: boolean;
}

export interface ConsoleMenuApplication extends DesktopMenuApplication {
  group: 'overview' | 'organization' | 'ai' | 'cost' | 'operations' | 'site';
  order: number;
}

export type ConsoleMenuRecord = Omit<ConsoleMenuApplication, 'icon'> & { icon: string };
export interface ConsoleMenu {
  applications: ConsoleMenuRecord[];
  aliases: Record<string, string>;
}

export interface DesktopMenuGroup {
  /** 展示分组的稳定 ID，如 `group.organization`；不决定权限或路由作用域。 */
  id: string;
  name: string;
  /**
   * 组内应用 ID 列表，可同时包含不同权限范围的应用。工作及系统应用引用
   * app 现有 desktopApplications 的 ID；管理应用引用本注册表的 ID。
   */
  applicationIds: string[];
}

/** 权限聚合的输入身份。 */
export interface MenuAccessContext {
  localOwner?: boolean;
  /** Server-verified grants used by launchers before entering a management scope. */
  managementScopes?: {
    menu?: ConsoleMenu;
    tenantId: string;
    roles: string[];
    kind?: 'personal' | 'team' | 'organization';
  }[];
  /** Explicit presentation capability from the product boundary, never from roles. */
  managementEnabled?: boolean;
  signedIn: boolean;
  roles: string[];
  /** 当前工作区（控制台）租户；platform / personal 应用不使用它。 */
  tenantId?: string;
}

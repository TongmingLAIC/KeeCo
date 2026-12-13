import { useMaterialHistory } from './MaterialsNavigation';
import { useSettingsLayout } from '@keeco/components/advanced/SettingsLayout';
import { Select, Tabs } from '@keeco/components/basic';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { WindowToolbar } from '@keeco/components/advanced/WindowToolbar';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';
import type { ReactNode } from 'react';
import { ChevronRight, LayoutGrid, List, type LucideIcon } from 'lucide-react';
import './WorkspaceAppPanels.css';
import './ResourceExplorer.css';

export interface ExplorerSection<T extends string = string> {
  value: T;
  label: string;
  icon: LucideIcon;
  count?: number;
}

/** One stable frame for both desktop previews and expanded applications. */
export function ResourceExplorer<T extends string>({
  title,
  section,
  sections,
  onChange,
  compact = false,
  showNavigation = true,
  children,
  actions,
  path,
  footer,
  className = '',
  presentation,
  inlineToolbar = false,
  sidebarTitle
}: {
  title: string;
  section: T;
  sections: ExplorerSection<T>[];
  onChange: (section: T) => void;
  compact?: boolean;
  showNavigation?: boolean;
  children: ReactNode;
  actions?: ReactNode;
  path?: ReactNode;
  footer?: ReactNode;
  className?: string;
  presentation?: 'catalog';
  /** Keep the page header inside the content column instead of the host titlebar. */
  inlineToolbar?: boolean;
  /** The sidebar column heading; defaults to `title`. */
  sidebarTitle?: string;
}) {
  useInterfaceLanguage();
  const settings = useSettingsLayout();
  const compactViewport = useMobileForm();
  const materials =
    Boolean(useMaterialHistory()) &&
    !compact &&
    !settings &&
    ['知识库', '收藏夹', '记忆'].some((label) => interfaceCopy(label) === title);
  const inlineScopes = settings || materials;
  const sidebar = showNavigation && !inlineScopes;
  const embedded = useDesktopWindow()?.embedded === true && !compact;
  const active = sections.find((item) => item.value === section);
  const Icon = active?.icon;
  const content = (
    <>
      <section className="resource-content" aria-label={interfaceCopy('{{v0}}内容', { v0: title })}>
        {children}
      </section>
      {footer && <footer className="resource-status">{footer}</footer>}
    </>
  );
  return (
    <div
      data-presentation={presentation}
      className={`resource-explorer ${compact ? 'is-compact' : 'workspace-app-page'}${sidebar ? '' : ' without-sidebar'}${settings ? ' settings-resource-explorer' : ''}${materials ? ' materials-resource-explorer' : ''}${inlineToolbar ? ' with-inline-toolbar' : ''} ${className}`}
    >
      {sidebar && (
        <aside className="resource-sidebar">
          {(!embedded || inlineToolbar) && (
            <div className="resource-sidebar-title">{sidebarTitle ?? title}</div>
          )}
          <nav aria-label={interfaceCopy('{{v0}}分类', { v0: title })}>
            {sections.map((item) => (
              <ControlButton
                htmlType="button"
                key={item.value}
                aria-current={section === item.value ? 'page' : undefined}
                onClick={() => onChange(item.value)}
                title={item.label}
                aria-label={item.label}
              >
                <item.icon size={compact ? 16 : 24} aria-hidden="true" />
                <span>{item.label}</span>
                {item.count !== undefined && <small>{item.count}</small>}
              </ControlButton>
            ))}
          </nav>
        </aside>
      )}
      <div className="resource-main">
        {((!settings && !materials) || actions || path) && (
          <WindowToolbar
            as="header"
            className="resource-toolbar"
            disabled={compact || materials || presentation === 'catalog' || inlineToolbar}
          >
            {(embedded || presentation === 'catalog' || inlineToolbar) &&
              !inlineScopes &&
              !path && <h1>{inlineToolbar ? title : (active?.label ?? title)}</h1>}
            {((!embedded && presentation !== 'catalog') || path) && !inlineToolbar && (
              <nav
                className="resource-path"
                aria-label={interfaceCopy('{{v0}}路径', { v0: title })}
              >
                {Icon && <Icon size={24} aria-hidden="true" />}
                <ControlButton
                  htmlType="button"
                  aria-label={(active?.label ?? title) + interfaceCopy('，返回根目录')}
                  onClick={() => onChange(section)}
                >
                  {active?.label ?? title}
                </ControlButton>
                {path && (
                  <>
                    <ChevronRight size={14} aria-hidden="true" />
                    {path}
                  </>
                )}
              </nav>
            )}
            {actions && <div className="resource-actions">{actions}</div>}
          </WindowToolbar>
        )}
        {inlineScopes && showNavigation && compactViewport && sections.length > 3 ? (
          <>
            <Select
              className="settings-resource-picker"
              aria-label={interfaceCopy('{{v0}}分类', { v0: title })}
              value={section}
              options={sections.map((item) => ({ value: item.value, label: item.label }))}
              onChange={onChange}
            />
            {content}
          </>
        ) : inlineScopes && showNavigation ? (
          <Tabs
            className="settings-resource-sections"
            tabBarStyle={
              materials ? { marginInline: 'var(--keeco-page-padding)', marginBottom: 0 } : undefined
            }
            activeKey={section}
            onChange={(value) => onChange(value as T)}
            items={sections.map((item) => ({
              key: item.value,
              label: item.label,
              children: item.value === section ? content : null
            }))}
          />
        ) : (
          content
        )}
      </div>
    </div>
  );
}

export function ExplorerLayoutSwitch({
  value,
  onChange
}: {
  value: 'grid' | 'list';
  onChange: (value: 'grid' | 'list') => void;
}) {
  useInterfaceLanguage();
  return (
    <div className="resource-layout-switch tm-option-tags" aria-label={interfaceCopy('显示方式')}>
      <ControlButton
        htmlType="button"
        aria-label={interfaceCopy('平铺视图')}
        title={interfaceCopy('平铺视图')}
        aria-pressed={value === 'grid'}
        onClick={() => onChange('grid')}
      >
        <LayoutGrid size={16} />
      </ControlButton>
      <ControlButton
        htmlType="button"
        aria-label={interfaceCopy('列表视图')}
        title={interfaceCopy('列表视图')}
        aria-pressed={value === 'list'}
        onClick={() => onChange('list')}
      >
        <List size={16} />
      </ControlButton>
    </div>
  );
}

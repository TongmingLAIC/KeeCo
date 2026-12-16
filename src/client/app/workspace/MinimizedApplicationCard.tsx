import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useState } from 'react';
import type { Location } from 'react-router-dom';
import { SystemCard } from '@keeco/components/basic/SystemCard';
import { WindowControls } from '@keeco/components/advanced/WindowControls';
import { personalRegistry, type MenuRegistry } from './menu/registry';
import { resolveManagementRoute } from './menu/resolve';
import { ApplicationGlyph, type DesktopApplication } from './applications';
import './MinimizedApplicationCard.css';

const settingsPages: Record<string, string> = {
  get appearance() {
    return interfaceCopy('外观');
  },
  get collaboration() {
    return interfaceCopy('任务偏好');
  },
  get preferences() {
    return interfaceCopy('任务偏好');
  },
  get voice() {
    return interfaceCopy('语音输入');
  },
  get advanced() {
    return interfaceCopy('高级设置');
  },
  get account() {
    return interfaceCopy('账号与安全');
  },
  get about() {
    return interfaceCopy('关于');
  }
};

/** The card references a retained application window; it never opens a second instance. */
export function MinimizedApplicationCard({
  application,
  location,
  registry = personalRegistry,
  hasUnsavedChanges,
  onRestore,
  onClose
}: {
  application: DesktopApplication;
  location: Location;
  registry?: MenuRegistry;
  hasUnsavedChanges: boolean;
  onRestore: () => void;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [collapsed, setCollapsed] = useState(false);
  const resolution = resolveManagementRoute(location.pathname, registry);
  const page =
    resolution &&
    registry
      .menuApplicationById(resolution.applicationId)
      ?.pages.find((item) => item.id === resolution.pageId);
  const settingsPage =
    application.id === 'settings'
      ? (settingsPages[new URLSearchParams(location.search).get('section') ?? 'appearance'] ??
        interfaceCopy('外观'))
      : undefined;
  const controls = (
    <WindowControls
      closeLabel={interfaceCopy('关闭{{v0}}卡片', { v0: application.name })}
      minimizeLabel={interfaceCopy('{{v0}}{{v1}}卡片', {
        v0: collapsed ? interfaceCopy('展开') : interfaceCopy('收起'),
        v1: application.name
      })}
      maximizeLabel={interfaceCopy('恢复{{v0}}窗口', { v0: application.name })}
      collapsed={collapsed}
      onClose={onClose}
      onMinimize={() => setCollapsed((value) => !value)}
      onMaximize={onRestore}
    />
  );
  return (
    <SystemCard
      title={application.name}
      aria-label={interfaceCopy('{{v0}}最小化卡片', { v0: application.name })}
      aria-labelledby={undefined}
      className={`os-card os-window desktop-minimized-card${collapsed ? ' is-collapsed' : ''}`}
      data-application-id={application.id}
      icon={<ApplicationGlyph application={application} />}
      action={controls}
      headingClassName="os-card-heading"
      bodyClassName="os-card-content"
    >
      <ControlButton
        className="desktop-minimized-restore"
        onClick={onRestore}
        aria-label={interfaceCopy('继续使用{{v0}}', { v0: application.name })}
      >
        <strong>{page?.label ?? settingsPage ?? application.description}</strong>
        <span>
          {hasUnsavedChanges ? interfaceCopy('有未保存内容') : interfaceCopy('当前页面已保留')}
        </span>
        <span className="desktop-minimized-action">{interfaceCopy('继续工作 →')}</span>
      </ControlButton>
    </SystemCard>
  );
}

import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Download, FolderOpen, RotateCw } from 'lucide-react';
import { Button, Tooltip } from '@keeco/components/basic';
import { useDesktopUpdate } from '../../shared/host/useDesktopUpdate';
import { readHostBridge } from '../../shared/host/hostBridge';
import { workspaceRailTooltipProps } from '../workspace/workspaceRailTooltip';
import './DesktopUpdateButton.css';

export function DesktopUpdateButton({
  details = false,
  collapsed = false
}: {
  details?: boolean;
  collapsed?: boolean;
}) {
  useInterfaceLanguage();
  const { state, act, pending, requestError, desktop, canSkip, skipped, setSkipped } =
    useDesktopUpdate();
  if (!desktop) return null;
  if (!readHostBridge()?.getUpdate)
    return details ? <p>{interfaceCopy('此版本不支持应用内更新，请下载新版安装包。')}</p> : null;
  if (!state)
    return details ? (
      <StatusNotice as="p" tone={requestError ? 'warning' : 'loading'} role="status">
        {requestError
          ? interfaceCopy('无法读取更新状态，请重新打开此页面。')
          : interfaceCopy('正在读取版本…')}
      </StatusNotice>
    ) : null;
  const visible =
    ['available', 'downloading', 'downloaded', 'installing'].includes(state.phase) ||
    (state.phase === 'error' && state.retry !== 'check');
  if (!details && (!visible || skipped)) return null;
  const install = state.phase === 'downloaded' || state.retry === 'install';
  const download = state.phase === 'available' || state.retry === 'download';
  const saved = state.mode === 'manual' && state.phase === 'available' && state.percent === 100;
  const label = saved
    ? interfaceCopy('查看安装包')
    : state.phase === 'downloading'
      ? interfaceCopy('下载中 {{v0}}%', { v0: Math.floor(state.percent) })
      : state.phase === 'installing'
        ? interfaceCopy('正在重启…')
        : state.phase === 'checking'
          ? interfaceCopy('检查中…')
          : install
            ? state.phase === 'error'
              ? interfaceCopy('重试安装')
              : interfaceCopy('重启更新')
            : download
              ? state.store
                ? interfaceCopy('前往 {{v0}} 更新', { v0: state.store })
                : state.phase === 'error'
                  ? interfaceCopy('重试下载')
                  : interfaceCopy('下载更新')
              : interfaceCopy('检查更新');
  const disabled =
    pending || ['disabled', 'checking', 'downloading', 'installing'].includes(state.phase);
  const error = requestError
    ? interfaceCopy('操作未完成，请重试。')
    : state.phase === 'error'
      ? state.retry === 'check'
        ? interfaceCopy('检查更新失败，请稍后重试。')
        : state.retry === 'download'
          ? state.store
            ? interfaceCopy('无法打开安装程序或商店，请重试。')
            : interfaceCopy('下载失败，当前版本可继续使用。')
          : interfaceCopy('安装未完成，请重试或重新打开应用。')
      : null;
  const tooltip = error ?? (state.version ? label + ' · ' + state.version : label);
  const Icon = install || state.phase === 'installing' ? RotateCw : saved ? FolderOpen : Download;
  const action = (
    <Button
      type={details ? 'default' : 'text'}
      className="desktop-update-action"
      aria-label={label}
      aria-haspopup={install ? 'dialog' : undefined}
      title={collapsed ? undefined : tooltip}
      disabled={disabled}
      onClick={() => void act(install ? 'install' : download ? 'download' : 'check')}
    >
      {collapsed && state.phase === 'downloading' ? (
        <span className="desktop-update-percent">{Math.floor(state.percent)}%</span>
      ) : (
        <Icon size={20} aria-hidden />
      )}
      {!collapsed && <span>{label}</span>}
    </Button>
  );
  return (
    <div className={`desktop-update${details ? ' desktop-update-details' : ''}`}>
      {details && (
        <p>
          {interfaceCopy('当前版本 ')}
          {state.currentVersion}
          {state.version ? interfaceCopy(' · 新版本 {{v0}}', { v0: state.version }) : ''}
        </p>
      )}
      {state.phase === 'disabled' ? (
        state.error === 'update_managed_by_apple' ? (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('请通过 TestFlight 或 App Store 更新此应用。')}
          </StatusNotice>
        ) : state.error === 'update_development_build' ? null : (
          <StatusNotice as="p" tone="info" role="status">
            {interfaceCopy('此安装包未配置更新通道。')}
          </StatusNotice>
        )
      ) : collapsed ? (
        <Tooltip {...workspaceRailTooltipProps} title={tooltip}>
          {action}
        </Tooltip>
      ) : (
        action
      )}
      {details && canSkip && (
        <Button type="text" disabled={pending} onClick={() => setSkipped(!skipped)}>
          {skipped ? interfaceCopy('恢复提醒') : interfaceCopy('跳过此版本')}
        </Button>
      )}
      {details && state.phase === 'downloaded' && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('更新已下载，重启前请先保存当前工作。')}
        </StatusNotice>
      )}
      {details && state.phase === 'idle' && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('当前没有可用更新。')}
        </StatusNotice>
      )}
      {details && state.mode === 'manual' && state.phase === 'available' && (
        <StatusNotice as="p" tone="info" role="status">
          {state.appImage
            ? interfaceCopy('下载后，在文件属性中允许执行 AppImage，再打开新版本。')
            : state.percent === 100
              ? interfaceCopy('已保存到下载文件夹，请打开安装包完成更新。')
              : interfaceCopy('下载后打开安装包完成更新。')}
        </StatusNotice>
      )}
      {details && state.notes && <p className="desktop-update-notes">{state.notes}</p>}
      {details && state.store && state.phase === 'available' && state.percent === 100 && (
        <StatusNotice as="p" tone="info" role="status">
          {interfaceCopy('请在 {{v0}} 中完成更新。', { v0: state.store })}
        </StatusNotice>
      )}
      {error && (
        <StatusNotice as="span" tone="error" className="desktop-update-error" role="alert">
          {error}
        </StatusNotice>
      )}
    </div>
  );
}

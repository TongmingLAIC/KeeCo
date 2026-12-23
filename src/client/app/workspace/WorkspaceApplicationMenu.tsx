import { useRef, useState } from 'react';
import { Button, KeeCoLogo, Modal } from '@keeco/components/basic';
import { ArrowDownToLine, ChevronRight, LayoutGrid, Monitor, Smartphone } from 'lucide-react';
import { MobileDownloadCode } from '../components/MobileDownloadCode';
import {
  SidebarMenuButton,
  moveSidebarMenuFocus
} from '@keeco/components/advanced/SidebarNavigation';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { installerKey, type DesktopDownload } from '../../shared/host/desktopDownloads';
import {
  useApplicationDownloads,
  type ApplicationDownloads
} from '../../shared/host/useApplicationDownloads';
import {
  downloadArchLabel,
  DownloadPlatformIcon,
  downloadPlatformNames
} from '../components/DownloadPlatformIcon';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { AccountSubmenu } from './AccountSubmenu';

type Selection = DesktopDownload | { platform: 'android' | 'ios'; url: string };

export function WorkspaceApplicationMenu({
  onShow
}: {
  onShow?: (catalog: ApplicationDownloads) => void;
}) {
  useInterfaceLanguage();
  const compact = useMobileForm();
  const [open, setOpen] = useState(false);
  const catalog = useApplicationDownloads();
  if (!catalog) return null;
  return (
    <AccountSubmenu
      label={interfaceCopy('应用程序')}
      icon={
        compact ? (
          <NavigationIcon name="applications" active={open} />
        ) : (
          <LayoutGrid size={18} aria-hidden />
        )
      }
      open={open}
      onActivate={compact || !onShow ? undefined : () => onShow(catalog)}
      onOpenChange={setOpen}
    >
      <PlatformMenu catalog={catalog} />
    </AccountSubmenu>
  );
}

export function ApplicationDownloadDialog({
  catalog,
  onClose
}: {
  catalog: ApplicationDownloads;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [selected, setSelected] = useState<Selection | null>(null);
  const restoreTarget = useRef<string | null>(null);
  const title = !selected
    ? interfaceCopy('应用程序')
    : 'arch' in selected
      ? interfaceCopy('下载桌面应用')
      : interfaceCopy('{{v0}} 版 KeeCo', { v0: downloadPlatformNames[selected.platform] });
  return (
    <Modal
      open
      centered
      overlaySize={selected ? 'compact' : 'navigation'}
      title={title}
      className="workspace-download-dialog"
      footer={null}
      onCancel={onClose}
    >
      {selected ? (
        <div className="workspace-download-details">
          <p>
            {'arch' in selected
              ? interfaceCopy('下载开始后，请从浏览器的下载列表中打开安装包。')
              : interfaceCopy('在移动设备上打开安装链接。')}
          </p>
          <dl>
            <dt>{interfaceCopy('应用')}</dt>
            <dd>KeeCo</dd>
            <dt>{'arch' in selected ? interfaceCopy('安装包') : interfaceCopy('平台')}</dt>
            <dd>
              {downloadPlatformNames[selected.platform]}
              {'arch' in selected && ` ${downloadArchLabel(selected)} · ${selected.version}`}
            </dd>
          </dl>
          {!('arch' in selected) && (
            <MobileDownloadCode platform={selected.platform} url={selected.url} size={160} />
          )}
          <Button
            autoFocus
            type="primary"
            onClick={() => {
              restoreTarget.current =
                'arch' in selected ? installerKey(selected) : selected.platform;
              setSelected(null);
            }}
          >
            {interfaceCopy('返回应用程序')}
          </Button>
        </div>
      ) : (
        <>
          <KeeCoLogo wordmark className="workspace-download-brand" />
          <div
            className="workspace-download-list keeco-sidebar-menu-list"
            ref={(menu) => {
              if (!menu || !restoreTarget.current) return;
              const target = menu.querySelector(
                `[data-download-target="${restoreTarget.current}"]`
              );
              restoreTarget.current = null;
              (target?.closest<HTMLElement>('[role="menuitem"]') ?? menu).focus();
            }}
            role="menu"
            aria-label={title}
            tabIndex={-1}
            onKeyDown={moveSidebarMenuFocus}
          >
            <PlatformMenu catalog={catalog} onSelect={setSelected} />
          </div>
        </>
      )}
    </Modal>
  );
}

function PlatformMenu({
  catalog,
  onSelect
}: {
  catalog: ApplicationDownloads;
  onSelect?: (item: Selection) => void;
}) {
  const { downloads, mobile } = catalog;
  const [active, setActive] = useState<'android' | 'ios' | null>(null);
  return (
    <>
      {(onSelect
        ? (['darwin', 'win32', 'linux'] as const)
        : (['win32', 'darwin', 'linux'] as const)
      ).map((platform) => {
        const packages = downloads.filter((item) => item.platform === platform);
        return packages.map((item) => {
          const name = `${downloadPlatformNames[platform]} ${downloadArchLabel(item)}`;
          return (
            <SidebarMenuButton
              key={installerKey(item)}
              data-download-target={onSelect && installerKey(item)}
              role="menuitem"
              href={item.url}
              onClick={() => onSelect?.(item)}
              download
              target="_blank"
              rel="noreferrer"
              aria-label={interfaceCopy('下载 {{v0}}', { v0: name })}
            >
              {onSelect ? (
                <Monitor size={18} aria-hidden />
              ) : (
                <DownloadPlatformIcon
                  platform={platform}
                  className="workspace-download-platform-icon"
                />
              )}
              <span>{onSelect ? downloadPlatformNames[platform] : name}</span>
              {onSelect && <small>{downloadArchLabel(item)}</small>}
              {onSelect ? (
                <ChevronRight size={16} aria-hidden />
              ) : (
                <ArrowDownToLine size={16} aria-hidden className="workspace-download-action-icon" />
              )}
            </SidebarMenuButton>
          );
        });
      })}
      {(onSelect ? (['ios', 'android'] as const) : (['android', 'ios'] as const)).map(
        (platform) => {
          const url = mobile[platform];
          if (!url) return null;
          return (
            <AccountSubmenu
              key={platform}
              label={downloadPlatformNames[platform]}
              detail={onSelect ? interfaceCopy('移动版') : undefined}
              onActivate={onSelect ? () => onSelect({ platform, url }) : undefined}
              icon={
                onSelect ? (
                  <Smartphone size={18} aria-hidden data-download-target={platform} />
                ) : (
                  <DownloadPlatformIcon
                    platform={platform}
                    className="workspace-download-platform-icon"
                  />
                )
              }
              open={active === platform}
              onOpenChange={(open) =>
                setActive((current) => (open ? platform : current === platform ? null : current))
              }
            >
              <MobileDownloadCode platform={platform} url={url} size={148} />
            </AccountSubmenu>
          );
        }
      )}
    </>
  );
}

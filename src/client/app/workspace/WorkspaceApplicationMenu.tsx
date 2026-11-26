import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { ArrowDownToLine, ExternalLink } from 'lucide-react';
import { desktopDownloadRoot } from '@keeco/contracts/download-publisher';
import { Button, QRCode } from '@keeco/components/basic';
import { SidebarLink, SidebarMenuButton } from '@keeco/components/advanced/SidebarNavigation';
import { NavigationIcon } from '@keeco/shared/icons/NavigationIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { mobileReleaseUrl } from '../../shared/host/desktopDownloads';
import { readHostBridge } from '../../shared/host/hostBridge';
import { useApplicationDownloads } from '../../shared/host/useApplicationDownloads';
import {
  downloadArchLabel,
  DownloadPlatformIcon,
  downloadPlatformNames,
  type DownloadPlatform
} from '../components/DownloadPlatformIcon';
import { AccountSubmenu } from './AccountSubmenu';

export function WorkspaceApplicationMenu() {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  return (
    <AccountSubmenu
      label={interfaceCopy('应用程序')}
      icon={<NavigationIcon name="applications" active={open} />}
      open={open}
      onOpenChange={setOpen}
    >
      <PlatformMenu />
    </AccountSubmenu>
  );
}

function PlatformMenu() {
  const desktop = Boolean(readHostBridge());
  const catalog = useApplicationDownloads(!desktop);
  const [active, setActive] = useState<DownloadPlatform | null>(null);
  const platforms: DownloadPlatform[] = desktop
    ? ['android', 'ios']
    : ['win32', 'darwin', 'linux', 'android', 'ios'];
  return platforms.map((platform) => (
    <AccountSubmenu
      key={platform}
      label={downloadPlatformNames[platform]}
      icon={
        <DownloadPlatformIcon platform={platform} className="workspace-download-platform-icon" />
      }
      open={active === platform}
      onOpenChange={(open) =>
        setActive((current) => (open ? platform : current === platform ? null : current))
      }
    >
      <PlatformOptions platform={platform} catalog={catalog} />
    </AccountSubmenu>
  ));
}

function PlatformOptions({
  platform,
  catalog
}: {
  platform: DownloadPlatform;
  catalog: ReturnType<typeof useApplicationDownloads>;
}) {
  const { publisher, downloads, loading, failed, retry } = catalog;
  const mobile = platform === 'android' || platform === 'ios';
  const needsCatalog = !mobile || !publisher;
  if (needsCatalog && loading)
    return (
      <StatusNotice as="p" tone="loading" className="workspace-download-status" role="status">
        {interfaceCopy('正在获取可用版本…')}
      </StatusNotice>
    );
  if (needsCatalog && failed)
    return (
      <>
        <StatusNotice as="p" tone="warning" className="workspace-download-status" role="alert">
          {interfaceCopy('暂时无法获取下载链接。')}
        </StatusNotice>
        <SidebarMenuButton
          role="menuitem"
          onClick={(event) => {
            event.currentTarget.closest<HTMLElement>('[role="menu"]')?.focus();
            retry();
          }}
        >
          {interfaceCopy('重试')}
        </SidebarMenuButton>
        {publisher && !mobile && (
          <SidebarLink
            kind="menu"
            role="menuitem"
            to={desktopDownloadRoot(publisher)}
            target="_blank"
            rel="noreferrer"
          >
            {interfaceCopy('下载目录')}
          </SidebarLink>
        )}
      </>
    );
  if (mobile && publisher?.mobilePlatforms.includes(platform)) {
    const url = mobileReleaseUrl(publisher, platform);
    return (
      <SidebarLink
        kind="menu"
        role="menuitem"
        className="workspace-mobile-release"
        to={url}
        target="_blank"
        rel="noreferrer"
      >
        <div className="workspace-mobile-release-copy">
          <strong>
            {interfaceCopy(platform === 'android' ? 'APK 发布页' : 'TestFlight 发布页')}{' '}
            <ExternalLink size={14} aria-hidden />
          </strong>
          <small>{interfaceCopy('扫码打开下载页')}</small>
        </div>
        <QRCode value={url} size={128} />
      </SidebarLink>
    );
  }
  const packages = downloads.filter((item) => item.platform === platform);
  if (!packages.length)
    return (
      <StatusNotice as="p" tone="info" className="workspace-download-status" role="status">
        {interfaceCopy('暂未提供')}
      </StatusNotice>
    );
  return packages.map((item) => {
    const arch = downloadArchLabel(item);
    return (
      <div className="workspace-download-package" key={item.arch}>
        <div>
          {arch}
          <small>{item.version}</small>
        </div>
        <Button
          role="menuitem"
          href={item.url}
          target="_blank"
          rel="noreferrer"
          color="primary"
          variant="outlined"
          size="small"
          icon={<ArrowDownToLine size={14} aria-hidden />}
          aria-label={interfaceCopy('下载 {{v0}}', {
            v0: `${downloadPlatformNames[platform]} ${arch} ${item.version}`
          })}
        >
          {interfaceCopy('下载')}
        </Button>
      </div>
    );
  });
}

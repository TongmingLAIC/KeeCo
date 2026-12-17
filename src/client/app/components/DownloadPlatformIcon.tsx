import { windowsLogoUrl } from '@keeco/shared/assets/logos';
import { AndroidLogo, AppleLogo, LinuxLogo } from '@keeco/shared/assets/logos/vendors';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { DesktopDownload } from '../../shared/host/desktopDownloads';

export function downloadArchLabel(item: DesktopDownload) {
  const arch =
    item.platform === 'darwin'
      ? item.arch === 'arm64'
        ? interfaceCopy('Apple 芯片')
        : interfaceCopy('Intel 芯片')
      : item.arch;
  return item.format ? arch + ' · ' + item.format : arch;
}

export const downloadPlatformNames = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
  android: 'Android',
  ios: 'iOS'
} as const;

export type DownloadPlatform = keyof typeof downloadPlatformNames;

export function DownloadPlatformIcon({
  platform,
  className
}: {
  platform: DownloadPlatform;
  className?: string;
}) {
  if (platform === 'win32')
    return <img className={className} src={windowsLogoUrl} alt="" aria-hidden="true" />;
  const Icon = platform === 'android' ? AndroidLogo : platform === 'linux' ? LinuxLogo : AppleLogo;
  return <Icon className={className} aria-hidden />;
}

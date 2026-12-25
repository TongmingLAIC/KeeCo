import { platform } from 'node:process';

export type DirectoryLinkType = 'junction' | 'dir';

/**
 * One link policy for the app's own directory links. Windows junctions need no
 * privilege, so workspace, skill and composition preparation never asks the
 * user for one; Unix and privileged hosts keep plain directory symlinks.
 */
export function directoryLinkType(host: string = platform): DirectoryLinkType {
  return host === 'win32' ? 'junction' : 'dir';
}

/**
 * A junction stores an absolute target and reads it back verbatim; some
 * volumes report the `\\?\` prefix. Normalize before comparing a link target
 * with what the app recorded.
 */
export function normalizeStoredLinkTarget(value: string): string {
  return value.startsWith('\\\\?\\') ? value.slice(4) : value;
}

/**
 * User-actionable guidance for a refused link creation, or null when the
 * failure is not a link-capability problem and should surface as-is.
 */
export function linkSetupGuidance(error: unknown, linkType?: DirectoryLinkType): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOSYS') return null;
  if (linkType === 'junction')
    return '本机拒绝了目录链接。请确认工作区位于本地 NTFS 磁盘，且链接目标不在网络驱动器上。';
  return '本机未授予符号链接权限。开启 Windows 开发者模式可获得完整链接能力（设置 → 系统 → 开发者选项 → 开发人员模式）。';
}

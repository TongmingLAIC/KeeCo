import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppUpdater } from 'electron-updater';
import type { MessageBoxOptions } from 'electron';
import { desktopText, type DesktopLanguage } from './localization.js';
import { DesktopUpdateController } from './update-controller.js';
import { parseUpdateConfig } from './update-feed.js';
import type { DesktopUpdateSnapshot } from './protocol.js';
import { downloadPublisherSchema } from '@keeco/contracts/download-publisher';
import {
  macStoreUpdatePort,
  manualUpdatePort,
  type ManualUpdatePort,
  type MacStoreUpdatePort
} from './manual-update.js';

export function downloadedUpdateDialog(
  { mode, version }: Pick<DesktopUpdateSnapshot, 'mode' | 'version'>,
  language: DesktopLanguage
): MessageBoxOptions {
  const manual = mode === 'manual';
  return {
    type: 'info',
    title: desktopText('KeeCo 更新', language),
    message: desktopText('新版本 {{v0}} 已下载', language, { v0: version }),
    detail: desktopText(
      manual
        ? '安装包已保存到下载文件夹，请打开安装包完成更新。'
        : '安装更新需要重启 KeeCo。请先保存当前工作。',
      language
    ),
    buttons: [
      desktopText(manual ? '查看安装包' : '重启更新', language),
      desktopText('稍后', language)
    ],
    defaultId: 1,
    cancelId: 1
  };
}

export async function createDesktopUpdates(options: {
  currentVersion: string;
  packaged: boolean;
  acceptance: boolean;
  appleStore?: boolean;
  openAppleStore?: (url: string) => Promise<void>;
  resources: string;
  changed: (state: DesktopUpdateSnapshot) => void;
  confirmDownloaded: (state: DesktopUpdateSnapshot) => Promise<boolean>;
  prepareInstall: () => Promise<void>;
  recoverInstall: () => Promise<void>;
  downloadInstaller: ManualUpdatePort['download'];
}): Promise<DesktopUpdateController> {
  let updater: AppUpdater | null = null;
  let manual: ManualUpdatePort | MacStoreUpdatePort | null = null;
  let reason: string | null = options.appleStore
    ? 'update_managed_by_apple'
    : 'update_development_build';
  if (options.packaged && !options.acceptance && options.appleStore && options.openAppleStore) {
    try {
      const raw = await readFile(join(options.resources, 'desktop-store-publisher.json'), 'utf8');
      manual = macStoreUpdatePort(JSON.parse(raw), options.openAppleStore);
    } catch {
      // Store builds without an Apple feed never fall back to a direct installer.
    }
  } else if (options.packaged && !options.acceptance && !options.appleStore) {
    const configPath = join(options.resources, 'desktop-update.json');
    try {
      const config = parseUpdateConfig(
        JSON.parse(await readFile(configPath, 'utf8')),
        process.platform,
        process.arch
      );
      const { createSignedUpdater } = await import('./signed-update-provider.js');
      updater = createSignedUpdater(config);
      reason = null;
    } catch (error) {
      reason = 'update_channel_not_configured';
      updater = null;
      // Only the absence of a signed configuration permits the separate manual channel.
      if (
        (error as NodeJS.ErrnoException).code === 'ENOENT' &&
        (error as NodeJS.ErrnoException).path === configPath &&
        ['darwin', 'win32', 'linux'].includes(process.platform) &&
        ['arm64', 'x64'].includes(process.arch)
      ) {
        try {
          const raw = await readFile(
            join(options.resources, 'desktop-manual-publisher.json'),
            'utf8'
          );
          const publisher = downloadPublisherSchema.parse(JSON.parse(raw));
          manual = manualUpdatePort(
            process.platform,
            process.arch,
            options.downloadInstaller,
            publisher
          );
        } catch {
          // Missing or invalid bundled publisher leaves the host disabled.
        }
      }
    }
  }
  return new DesktopUpdateController(
    options.currentVersion,
    updater,
    options.changed,
    options.confirmDownloaded,
    options.prepareInstall,
    options.recoverInstall,
    reason,
    manual
  );
}

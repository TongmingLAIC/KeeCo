import updaterModule from 'electron-updater';
import { GenericProvider } from 'electron-updater/out/providers/GenericProvider.js';
import type { AppUpdater } from 'electron-updater';
import type { ProviderRuntimeOptions } from 'electron-updater/out/providers/Provider.js';
import { fetchUpdateFeed, verifyUpdateFeed, type DesktopUpdateConfig } from './update-feed.js';

interface SignedProviderOptions {
  config: DesktopUpdateConfig;
}

export class SignedUpdateProvider extends GenericProvider {
  private readonly options: SignedProviderOptions;
  constructor(value: unknown, updater: AppUpdater, runtime: ProviderRuntimeOptions) {
    const options = value as SignedProviderOptions;
    super({ provider: 'generic', url: new URL('.', options.config.feedUrl).href }, updater, {
      ...runtime,
      isUseMultipleRangeRequest: false
    });
    this.options = options;
  }
  override async getLatestVersion() {
    return verifyUpdateFeed(
      await fetchUpdateFeed(this.options.config.feedUrl),
      this.options.config
    );
  }
}

export function createSignedUpdater(config: DesktopUpdateConfig): AppUpdater {
  const updater = updaterModule.autoUpdater;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.autoRunAppAfterInstall = true;
  updater.allowPrerelease = config.channel === 'beta';
  updater.allowDowngrade = false;
  updater.disableWebInstaller = true;
  updater.disableDifferentialDownload = false;
  updater.logger = null;
  const provider = {
    provider: 'custom' as const,
    updateProvider: SignedUpdateProvider,
    config
  };
  updater.setFeedURL(provider);
  return updater;
}

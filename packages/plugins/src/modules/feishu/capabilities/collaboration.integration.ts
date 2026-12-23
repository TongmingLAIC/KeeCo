import type { PluginRegistration } from '../../../composition/mount.js';
import { createFeishuPlugin } from '@keeco/plugins/feishu';
export {
  availableFeishuMcpCatalog,
  calendarCallbackPage,
  createFeishuAppAuthMethod,
  createFeishuDirectoryLoader,
  createFeishuPlugin,
  feishuCatalogSyncOf,
  feishuCredential,
  feishuDomainOperations,
  feishuMcpAutoModule,
  feishuMcpCatalog,
  feishuMcpModules,
  readFeishuGrantedScopes,
  readFeishuPublishedApplication
} from '@keeco/plugins/feishu';
export type { FeishuApi, FeishuAuth } from '@keeco/plugins/feishu';
export { feishuMessagingApplication as collaborationApplication } from '../messaging.js';

export function feishuRegistration(
  ...args: Parameters<typeof createFeishuPlugin>
): PluginRegistration {
  return { name: '@keeco/plugins/feishu', plugin: createFeishuPlugin(...args) };
}

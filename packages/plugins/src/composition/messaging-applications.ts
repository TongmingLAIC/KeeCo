import type { Plugin } from '@keeco/cordis';
import contributions from './bindings/messaging.application.js';
import {
  messagingConfigurationView,
  mergeMessagingConfiguration,
  messagingConfigurationVersion,
  type CaptureMessagingInstallation,
  type MessagingApplicationDefinition
} from '@keeco/channels';

export interface MessagingApplicationContribution {
  application: MessagingApplicationDefinition;
  createPlugin?(capture?: CaptureMessagingInstallation): Plugin.Object;
  connectorChannel?: {
    name: string;
    create(capture: CaptureMessagingInstallation): Plugin.Object;
  };
  canonicalizeAccount?(identity: string): string;
}

const entries: readonly MessagingApplicationContribution[] = contributions;
const byId = new Map<string, MessagingApplicationDefinition>();
const byKey = new Map<string, MessagingApplicationDefinition>();
const packages = new Set<string>();
const entryIds = new Set<string>();
for (const { application, connectorChannel, createPlugin } of entries) {
  const { id, packageName, entryId, catalogKeys } = application;
  if (
    !id ||
    byId.has(id) ||
    packages.has(packageName) ||
    entryIds.has(entryId) ||
    (connectorChannel && createPlugin)
  )
    throw new Error('Conflicting messaging application: ' + id);
  byId.set(id, application);
  packages.add(packageName);
  entryIds.add(entryId);
  for (const key of catalogKeys) {
    if (!key || byKey.has(key)) throw new Error('Conflicting messaging catalog key: ' + key);
    byKey.set(key, application);
  }
}
export const messagingApplications: readonly MessagingApplicationDefinition[] = [...byId.values()];
export const messagingApplicationByKey = (key: string) => byKey.get(key);
export const messagingApplicationById = (id: string) => byId.get(id);
export const channelProvider = (key: string) => messagingApplicationByKey(key)?.id;
export const channelConfigurationVersion = messagingConfigurationVersion;
export function publicChannel(provider: string, payload: unknown, writable: boolean) {
  const application = messagingApplicationById(provider);
  if (!application) throw new Error('Unknown messaging application');
  return messagingConfigurationView(application, payload, writable);
}
export function mergeChannel(
  provider: string,
  current: unknown,
  values: Record<string, unknown>,
  invalid: (message: string) => Error
) {
  const application = messagingApplicationById(provider);
  if (!application) throw invalid('应用未注册。');
  return mergeMessagingConfiguration(application, current, values, invalid);
}

export function createMessagingApplicationRegistrations(capture?: CaptureMessagingInstallation) {
  return entries.flatMap(({ application, createPlugin }) =>
    createPlugin ? [{ name: application.packageName, plugin: createPlugin(capture) }] : []
  );
}

export function connectorChannelApplications() {
  return entries.flatMap(({ application, connectorChannel }) =>
    connectorChannel ? [{ provider: application.id, ...connectorChannel }] : []
  );
}
export const messagingApplicationIds = messagingApplications.map((application) => application.id);

export const messagingIdentityPolicy = (provider: string) =>
  messagingApplicationById(provider)?.identity ?? null;

export const messagingAccountMigrations = entries.flatMap(({ application, canonicalizeAccount }) =>
  canonicalizeAccount ? [{ provider: application.id, canonicalize: canonicalizeAccount }] : []
);

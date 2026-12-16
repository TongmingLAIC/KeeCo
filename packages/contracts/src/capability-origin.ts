import { z } from 'zod';
import { storedBuiltinPackageName } from './plugin-definition.js';

/** Where a capability reached this host. The host decides from its own records; a package never labels itself. */
export const capabilityOrigins = ['builtin', 'user', 'enterprise', 'community'] as const;
export const capabilityOriginSchema = z.enum(capabilityOrigins);
export type CapabilityOrigin = z.infer<typeof capabilityOriginSchema>;

/**
 * How a package's bytes entered the host. Recorded with the revision at import time.
 * `authored` is a package its user developed and saved from the creator center.
 */
export const pluginAcquisitionChannels = [
  'builtin',
  'local',
  'authored',
  'framework',
  'generated',
  'market',
  'manifest'
] as const;
export const pluginAcquisitionSchema = z.strictObject({
  channel: z.enum(pluginAcquisitionChannels),
  /** Locator of the channel: market index, framework, producer or manifest URL. */
  source: z.string().min(1).max(2048).optional()
});
export type PluginAcquisition = z.infer<typeof pluginAcquisitionSchema>;

const channelOrigins: Record<PluginAcquisition['channel'], CapabilityOrigin> = {
  builtin: 'builtin',
  market: 'community',
  manifest: 'community',
  local: 'user',
  authored: 'user',
  framework: 'user',
  generated: 'user'
};

/**
 * An enterprise and the shipping host each override how the bytes arrived.
 * A revision imported before channels were recorded belongs to the host's user.
 */
export function capabilityOrigin(facts: {
  enterprise?: boolean | undefined;
  shipped?: boolean | undefined;
  acquisition?: PluginAcquisition | null | undefined;
}): CapabilityOrigin {
  if (facts.enterprise) return 'enterprise';
  if (facts.shipped) return 'builtin';
  return facts.acquisition ? channelOrigins[facts.acquisition.channel] : 'user';
}

/** The connection plugins that open the enterprise and the community source. */
export const connectionPluginKeys = {
  enterprise: 'starmap',
  community: 'linkee-community'
} as const;
export const capabilityConnectionsSchema = z.strictObject({
  enterprise: z.boolean(),
  community: z.boolean()
});
export type CapabilityConnections = z.infer<typeof capabilityConnectionsSchema>;

/** A source that needs a connection is offered once its plugin runs for this host's user. */
export function capabilityConnections(
  installations: readonly {
    installation: { observedState: string };
    revision: { packageKey: string };
  }[]
): CapabilityConnections {
  const enabled = (key: string) =>
    installations.some(
      (row) =>
        ['active', 'partially_active'].includes(row.installation.observedState) &&
        storedBuiltinPackageName(row.revision.packageKey) === '@keeco/plugins/' + key
    );
  return {
    enterprise: enabled(connectionPluginKeys.enterprise),
    community: enabled(connectionPluginKeys.community)
  };
}

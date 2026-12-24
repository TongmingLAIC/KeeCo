import {
  channelRegistryPlugin,
  channelRoutingIdentity,
  createChannelAdapterPlugin,
  migrateChannelAccounts,
  ChannelCredentialSource,
  GrantChannelCredentialsReader,
  OutboundRunCompletion,
  OutboundService,
  SqlChannelCredentialsReader,
  SqlOutboundStore,
  SqlRunCompletionRouteStore,
  type ChannelAdapter,
  type OutboundCipher
} from '@keeco/channels';
import { SqlCredentialStore, createCredentialsPlugin } from '@keeco/credentials';
import type { SecretsBox } from '@keeco/secrets';
import { postgresEngine, postgresIsolatedEngine, type createPool } from '@keeco/storage';
import { pgAccountPluginContext, pgPluginOwner } from '@keeco/identity';
import {
  connectorChannelApplications,
  createMessagingApplicationRegistrations,
  messagingApplicationIds,
  messagingAccountMigrations,
  messagingApplications
} from '@keeco/plugins/composition/messaging-applications';
import { PluginUnavailableError } from '../../plugin-errors.js';
import type { PlatformRuntime } from '../../runtime.js';

type Pool = ReturnType<typeof createPool>;

type CaptureMessagingInstallation = import('@keeco/channels').CaptureMessagingInstallation;
type AdapterEntry = { name: string; plugin: ReturnType<typeof createChannelAdapterPlugin> };
export interface ChannelAdaptersAssemblyDeps {
  readonly pool: Pool | null;
  readonly runtime: PlatformRuntime;
  readonly secretsBox: SecretsBox | null;
  readonly dbSchema: string;
  readonly channelAdapters?: ChannelAdapter[];
  readonly captureAccountPlugin: (
    provider: string,
    scope: { tenantId: string; userId: string }
  ) => Promise<Awaited<ReturnType<CaptureMessagingInstallation>> | undefined>;
}

export interface ChannelAdaptersAssembly {
  readonly sealedCredentials: SqlCredentialStore | null;
  readonly credentialStore: ChannelCredentialSource | null;
  readonly channelCredentialsReader: GrantChannelCredentialsReader | null;
  readonly captureMessagingInstallation: import('@keeco/channels').CaptureMessagingInstallation;
  readonly channelRegistry: PlatformRuntime['context']['channelRegistry']['registry'];
  readonly connectorChannels: ReadonlyMap<string, AdapterEntry>;
  readonly channelAdapterFibers: Awaited<ReturnType<PlatformRuntime['composition']['mountAll']>>;
  readonly channelCipher: OutboundCipher | null;
  readonly routingIdentity: ReturnType<typeof channelRoutingIdentity> | undefined;
  readonly channelOutboundStore: SqlOutboundStore | null;
  readonly channelOutbound: OutboundService | null;
  readonly channelCompletion: OutboundRunCompletion | null;
  readonly channelRouteStore: SqlRunCompletionRouteStore | null;
}

/**
 * Messaging channel plane: applications contribute verified message protocols
 * through the shared registry. The host owns identity binding, durable
 * delivery and credential storage; each application's Cordis lifetime owns
 * its adapter. Missing or ambiguous grants fail closed. Existing channel rows
 * remain a recovery source when no sealed credential record exists. Test
 * adapters use the same registration boundary.
 */
export async function assembleChannelAdapters(
  deps: ChannelAdaptersAssemblyDeps
): Promise<ChannelAdaptersAssembly> {
  const { pool, runtime, secretsBox } = deps;
  const legacyChannelCredentials = pool
    ? new SqlChannelCredentialsReader(postgresEngine(pool, { detached: true }))
    : null;
  const credentialEngine = pool ? postgresIsolatedEngine(pool) : null;
  const sealedCredentials =
    credentialEngine && secretsBox ? new SqlCredentialStore(credentialEngine, secretsBox) : null;
  const credentialStore = pool
    ? new ChannelCredentialSource(
        sealedCredentials,
        legacyChannelCredentials,
        messagingApplicationIds
      )
    : null;
  if (credentialStore) {
    await runtime.composition.mount({
      name: '@keeco/credentials',
      plugin: createCredentialsPlugin(credentialStore)
    });
  }
  const channelCredentialsReader = credentialStore
    ? new GrantChannelCredentialsReader(credentialStore)
    : null;
  const captureMessagingInstallation: CaptureMessagingInstallation = async (provider, tenantId) => {
    if (!pool) throw new PluginUnavailableError();
    const owner = await pgPluginOwner(pool, tenantId);
    const account = owner.kind === 'account' ? await pgAccountPluginContext(pool, owner.id) : null;
    const check = await deps.captureAccountPlugin(provider, {
      tenantId,
      userId: account?.userId ?? ''
    });
    if (!check) throw new PluginUnavailableError();
    return check;
  };
  const companions = connectorChannelApplications();
  const connectorChannels = new Map<string, AdapterEntry>();
  const channelPlugins: AdapterEntry[] = [];
  if (deps.channelAdapters) {
    for (const adapter of deps.channelAdapters) {
      const entry = {
        name:
          messagingApplications.find((app) => app.id === adapter.provider)?.packageName ??
          '@keeco/channels/' + adapter.provider,
        plugin: createChannelAdapterPlugin(adapter)
      };
      if (companions.some(({ provider }) => provider === adapter.provider)) {
        if (connectorChannels.has(adapter.provider))
          throw new Error('Duplicate connector channel: ' + adapter.provider);
        connectorChannels.set(adapter.provider, entry);
      } else channelPlugins.push(entry);
    }
  } else if (credentialStore) {
    channelPlugins.push(...createMessagingApplicationRegistrations(captureMessagingInstallation));
    for (const { provider, name, create } of companions)
      connectorChannels.set(provider, { name, plugin: create(captureMessagingInstallation) });
  }
  await runtime.composition.mount({
    name: '@keeco/channels/registry',
    plugin: channelRegistryPlugin
  });
  const channelRegistry = runtime.context.channelRegistry.registry;
  const channelAdapterFibers = await runtime.composition.mountAll(channelPlugins);
  const channelCipher: OutboundCipher | null = secretsBox
    ? {
        seal: (plaintext, aad) =>
          Promise.resolve(secretsBox.encrypt(plaintext.toString('utf8'), aad)),
        open: (ciphertext, aad) =>
          Promise.resolve(Buffer.from(secretsBox.decrypt(ciphertext, aad), 'utf8'))
      }
    : null;
  if (pool && channelCipher)
    await migrateChannelAccounts(pool, channelCipher, messagingAccountMigrations);
  const routingIdentity =
    pool && channelCipher ? channelRoutingIdentity(pool, channelCipher) : undefined;
  const channelOutboundStore = pool
    ? new SqlOutboundStore(postgresEngine(pool, { detached: true }))
    : null;
  const channelOutbound =
    channelOutboundStore && channelCipher
      ? new OutboundService(channelOutboundStore, channelCipher, {
          ...(routingIdentity ? { routingIdentity } : {})
        })
      : null;
  const channelCompletion = channelOutbound ? new OutboundRunCompletion(channelOutbound) : null;
  const channelRouteStore = pool
    ? new SqlRunCompletionRouteStore(postgresEngine(pool, { detached: true }))
    : null;
  return {
    sealedCredentials,
    credentialStore,
    channelCredentialsReader,
    captureMessagingInstallation,
    channelRegistry,
    connectorChannels,
    channelAdapterFibers,
    channelCipher,
    routingIdentity,
    channelOutboundStore,
    channelOutbound,
    channelCompletion,
    channelRouteStore
  };
}

import {
  channelRegistryPlugin,
  channelRoutingIdentity,
  createChannelAdapterPlugin,
  createCredentialBackedChannelPlugin,
  migrateChannelAccounts,
  ChannelCredentialSource,
  GrantChannelCredentialsReader,
  OutboundRunCompletion,
  OutboundService,
  PgChannelCredentialsReader,
  PgOutboundStore,
  PgRunCompletionRouteStore,
  type ChannelAdapter,
  type OutboundCipher
} from '@keeco/channels';
import { PgCredentialStore, createCredentialsPlugin } from '@keeco/credentials';
import type { SecretsBox } from '@keeco/secrets';
import type { createPool } from '@keeco/storage';
import { pgAccountPluginContext, pgPluginOwner } from '@keeco/identity';
import { PgConnectionCoreStore } from '@keeco/plugins/connections';
import { createFeishuChannelAdapter } from '@keeco/plugins/feishu/channels';
import {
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
type FeishuEntry = { name: string; plugin: ReturnType<typeof createCredentialBackedChannelPlugin> };
type MessagingEntry = ReturnType<typeof createMessagingApplicationRegistrations>[number];
type ChannelPluginEntry = AdapterEntry | FeishuEntry | MessagingEntry;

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
  readonly sealedCredentials: PgCredentialStore | null;
  readonly connectionCoreStore: PgConnectionCoreStore | null;
  readonly credentialStore: ChannelCredentialSource | null;
  readonly channelCredentialsReader: GrantChannelCredentialsReader | null;
  readonly captureMessagingInstallation: import('@keeco/channels').CaptureMessagingInstallation;
  readonly channelRegistry: PlatformRuntime['context']['channelRegistry']['registry'];
  readonly feishuChannel: ChannelPluginEntry | undefined;
  readonly channelAdapterFibers: Awaited<ReturnType<PlatformRuntime['composition']['mountAll']>>;
  readonly channelCipher: OutboundCipher | null;
  readonly routingIdentity: ReturnType<typeof channelRoutingIdentity> | undefined;
  readonly channelOutboundStore: PgOutboundStore | null;
  readonly channelOutbound: OutboundService | null;
  readonly channelCompletion: OutboundRunCompletion | null;
  readonly channelRouteStore: PgRunCompletionRouteStore | null;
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
  const { pool, runtime, secretsBox, dbSchema } = deps;
  const legacyChannelCredentials = pool ? new PgChannelCredentialsReader(pool) : null;
  const sealedCredentials = pool && secretsBox ? new PgCredentialStore(pool, secretsBox) : null;
  const connectionCoreStore = pool ? new PgConnectionCoreStore(pool, dbSchema) : null;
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
  const productionChannelPlugins = credentialStore
    ? [
        ...createMessagingApplicationRegistrations(captureMessagingInstallation),
        {
          name: '@keeco/channels/feishu',
          plugin: createCredentialBackedChannelPlugin(
            'feishu',
            (credentials) => createFeishuChannelAdapter({ credentials }),
            captureMessagingInstallation
          )
        }
      ]
    : [];
  await runtime.composition.mount({
    name: '@keeco/channels/registry',
    plugin: channelRegistryPlugin
  });
  const channelRegistry = runtime.context.channelRegistry.registry;
  const channelPlugins = deps.channelAdapters
    ? deps.channelAdapters.map((adapter) => ({
        name:
          messagingApplications.find((application) => application.id === adapter.provider)
            ?.packageName ?? `@keeco/channels/${adapter.provider}`,
        plugin: createChannelAdapterPlugin(adapter)
      }))
    : productionChannelPlugins;
  const feishuChannel = channelPlugins.find(
    (entry) => entry.name === '@keeco/channels/feishu' || entry.name === '@keeco/plugins/feishu'
  );
  const channelAdapterFibers = await runtime.composition.mountAll(
    channelPlugins.filter((entry) => entry !== feishuChannel)
  );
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
  const channelOutboundStore = pool ? new PgOutboundStore(pool) : null;
  const channelOutbound =
    channelOutboundStore && channelCipher
      ? new OutboundService(channelOutboundStore, channelCipher, {
          ...(routingIdentity ? { routingIdentity } : {})
        })
      : null;
  const channelCompletion = channelOutbound ? new OutboundRunCompletion(channelOutbound) : null;
  const channelRouteStore = pool ? new PgRunCompletionRouteStore(pool) : null;
  return {
    sealedCredentials,
    connectionCoreStore,
    credentialStore,
    channelCredentialsReader,
    captureMessagingInstallation,
    channelRegistry,
    feishuChannel,
    channelAdapterFibers,
    channelCipher,
    routingIdentity,
    channelOutboundStore,
    channelOutbound,
    channelCompletion,
    channelRouteStore
  };
}

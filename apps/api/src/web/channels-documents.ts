import {
  createMessagingApplicationRegistrations,
  messagingApplications,
  messagingApplicationIds,
  messagingAccountMigrations
} from '@keeco/plugins/composition/messaging-applications';
import {
  channelRoutingIdentity,
  migrateChannelAccounts,
  ChannelCredentialSource,
  channelRegistryPlugin,
  createChannelAdapterPlugin,
  createCredentialBackedChannelPlugin
} from '@keeco/channels';
import { pgAccountPluginContext, pgPluginOwner } from '@keeco/identity';
import { builtinTemplateManifest } from '@keeco/office';
import {
  artifactTemplateBlobs,
  createDocumentOfficePlugin,
  createOfficeUseWrites,
  membershipVisibleTenants,
  officeManagement,
  officeProjection,
  pgOfficeTemplateCatalog,
  type OfficePluginOptions
} from '@keeco/plugins/documents';
import { officeUseRunReader } from '../office-use-writes.js';
import { followOfficeHost } from '../office-host-follow.js';
import { PluginUnavailableError } from '../plugin-errors.js';
import {
  GrantChannelCredentialsReader,
  OutboundRunCompletion,
  OutboundService,
  SqlChannelCredentialsReader,
  SqlOutboundStore,
  SqlRunCompletionRouteStore,
  type OutboundCipher
} from '@keeco/channels';
import { HostTokenSigner, type DocumentActor } from '@keeco/document';
import { SqlConnectionCoreStore } from '@keeco/plugins/connections';
import { SqlCredentialStore, createCredentialsPlugin } from '@keeco/credentials';
import { createFeishuChannelAdapter } from '@keeco/plugins/feishu/channels';
import { pgTransaction, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { DocumentHostAttachments } from '../document-attachments.js';
import {
  OFFICE_DEPLOYMENT_INSTALLATION,
  createOfficePluginExecutorForHost,
  firstPartyOfficeAuthorizer,
  officeAttachmentsFromDocumentHost,
  officePluginGrantVerifier
} from '../office-invoker.js';
import type { CatalogsScope } from './catalogs.js';

/** @internal */
export async function composeChannelsAndDocuments(d: CatalogsScope) {
  const {
    artifactMeta,
    artifacts,
    captureAccountPlugin,
    composition,
    config,
    documentStore,
    identity,
    localTrustedExecutors,
    monitor,
    options,
    pool,
    roleDirectory,
    runStore,
    runtime,
    runtimePluginControls,
    secretsBox,
    skills
  } = d;
  // Applications contribute verified message protocols through the shared registry.
  // The host owns identity binding, durable delivery and credential storage; each
  // application's Cordis lifetime owns its adapter. Missing or ambiguous grants
  // fail closed. Existing channel rows remain a recovery source when no sealed
  // credential record exists. Test adapters use the same registration boundary.
  const legacyChannelCredentials = pool
    ? new SqlChannelCredentialsReader(postgresEngine(pool, { detached: true }))
    : null;
  const credentialEngine = pool ? postgresIsolatedEngine(pool) : null;
  const sealedCredentials =
    credentialEngine && secretsBox ? new SqlCredentialStore(credentialEngine, secretsBox) : null;
  const connectionCoreStore = credentialEngine
    ? new SqlConnectionCoreStore(credentialEngine)
    : null;
  const credentialStore = pool
    ? new ChannelCredentialSource(
        sealedCredentials,
        legacyChannelCredentials,
        messagingApplicationIds
      )
    : null;
  if (credentialStore) {
    await composition.mount({
      name: '@keeco/credentials',
      plugin: createCredentialsPlugin(credentialStore)
    });
  }
  const channelCredentialsReader = credentialStore
    ? new GrantChannelCredentialsReader(credentialStore)
    : null;
  const captureMessagingInstallation: import('@keeco/channels').CaptureMessagingInstallation =
    async (provider, tenantId) => {
      if (!pool) throw new PluginUnavailableError();
      const owner = await pgPluginOwner(pool, tenantId);
      const account =
        owner.kind === 'account' ? await pgAccountPluginContext(pool, owner.id) : null;
      const check = await captureAccountPlugin(provider, {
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
  await composition.mount({ name: '@keeco/channels/registry', plugin: channelRegistryPlugin });
  const channelRegistry = runtime.context.channelRegistry.registry;
  const channelPlugins = options.channelAdapters
    ? options.channelAdapters.map((adapter) => ({
        name:
          messagingApplications.find((application) => application.id === adapter.provider)
            ?.packageName ?? `@keeco/channels/${adapter.provider}`,
        plugin: createChannelAdapterPlugin(adapter)
      }))
    : productionChannelPlugins;
  const feishuChannel = channelPlugins.find(
    (entry) => entry.name === '@keeco/channels/feishu' || entry.name === '@keeco/plugins/feishu'
  );
  const channelAdapterFibers = await composition.mountAll(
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
  const documentAttachments =
    artifacts !== null && artifactMeta !== null
      ? new DocumentHostAttachments(artifacts, artifactMeta)
      : null;
  const documentHost =
    documentStore !== null && config.document !== null && documentAttachments !== null
      ? {
          store: documentStore,
          attachments: documentAttachments,
          authorizeActor: async (actor: DocumentActor): Promise<boolean> => {
            if (!identity || !roleDirectory) {
              throw new Error('Document subject authority unavailable');
            }
            // The current Host wire actor is explicitly a USER. Do not guess a
            // service identity or substitute the operator if that user is absent.
            // userById includes the durable account/membership liveness check.
            const user = await identity.userById(actor.userId);
            if (!user || user.status !== 'active' || user.tenantId !== actor.tenantId) {
              return false;
            }
            return (await roleDirectory.getTenantStatus(actor.tenantId)) === 'active';
          },
          tokens: new HostTokenSigner(
            Buffer.from(config.document.hostTokenKey, 'base64'),
            config.document.hostTokenTtlMs,
            {
              store: documentStore,
              resolveAttachmentIdentity: (actor, id) => documentAttachments.metadata(actor, id)
            }
          )
        }
      : null;
  // Office (P14-5b production wiring): executor for agent plugin.keeco-office
  // plus the frontend plugin-tool HTTP path. Requires the Document store and
  // the artifact plane; without either the HTTP invoker stays null (503).
  // B03/V86: the authorizer pins the deployment identity and re-checks host
  // liveness on every dispatch — a disposed Office fiber refuses further
  // calls instead of honoring a stale grant. It also admits the
  // collaboration target's server-minted `collaboration:<runId>` family,
  // exactly like the worker composition: the API's own dispatch loop
  // executes native collaboration Office runs in-process, and without the
  // prefix every such call is refused with permission_denied.
  const officeUseWrites =
    pool && runStore && documentStore
      ? createOfficeUseWrites(
          postgresEngine(pool, { detached: true }),
          documentStore,
          officeUseRunReader(runStore)
        )
      : null;
  const officePluginOptions: OfficePluginOptions | null =
    documentStore !== null && documentAttachments !== null
      ? {
          store: documentStore,
          ...(officeUseWrites ? { writeActivity: officeUseWrites.activity } : {}),
          attachments: officeAttachmentsFromDocumentHost(documentAttachments),
          // US09→US11: a confirmed human version fans out to every session
          // holding the document (supersedes relation → stale dependent
          // verifications). Fires AFTER the durable commit and never fails
          // it; unwired (no session block yet) is a no-op.
          onHumanVersionCommitted: (commit) =>
            d.officeVersionPropagation ? d.officeVersionPropagation(commit) : Promise.resolve(),
          ...(pool && artifacts
            ? {
                templates: pgOfficeTemplateCatalog(
                  async (sql, params) => (await pool.query(sql, params as never[])).rows,
                  artifactTemplateBlobs(artifacts),
                  membershipVisibleTenants(
                    async (sql, params) => (await pool.query(sql, params as never[])).rows
                  ),
                  builtinTemplateManifest,
                  (action) =>
                    pgTransaction(pool, (client) =>
                      action(
                        async (sql, params) => (await client.query(sql, params as never[])).rows
                      )
                    )
                )
              }
            : {}),
          installationAuthorizer: firstPartyOfficeAuthorizer({
            installations: [OFFICE_DEPLOYMENT_INSTALLATION],
            installationPrefixes: ['session:'],
            // Agent plugin bindings seal the tenant's live plugin-platform
            // installation id — admit exactly the durable grant rows (B03/V86).
            ...(pool ? { liveGrant: officePluginGrantVerifier(pool) } : {}),
            isLive: () => d.officeHost !== null && !d.officeHost.released,
            onRefused: (reason) =>
              monitor.record({
                layer: 'L3',
                level: 'warn',
                component: 'office',
                name: 'office.dispatch_refused',
                message: reason
              })
          })
        }
      : null;
  if (officePluginOptions) {
    const officePlugin = createDocumentOfficePlugin({
      ...officePluginOptions,
      ...(skills && artifacts ? { skills, skillArtifacts: artifacts } : {})
    });
    const officeEntry = {
      name: '@keeco/plugins/documents',
      projection: runtimePluginControls
        ? { ...officeProjection, management: officeManagement }
        : officeProjection,
      plugin: officePlugin
    };
    d.officeFiber = await composition.mount(
      runtimePluginControls
        ? runtimePluginControls.registration('keeco.office', officeEntry)
        : officeEntry
    );
    d.officeHost = followOfficeHost(() => {
      try {
        return runtime.context.office ?? null;
      } catch {
        return null;
      }
    });
    d.officeRuntime = createOfficePluginExecutorForHost(d.officeHost);
    localTrustedExecutors.push(d.officeRuntime.executor);
  }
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
    channelRouteStore,
    documentAttachments,
    documentHost,
    officeUseWrites,
    officePluginOptions
  };
}

/** @internal */
export type ChannelsAndDocumentsScope = CatalogsScope &
  Awaited<ReturnType<typeof composeChannelsAndDocuments>>;

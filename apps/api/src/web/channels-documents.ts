import { assembleChannelAdapters } from '../composition/web/channel-adapters-assembly.js';
import { assembleOffice } from '../composition/web/office-assembly.js';
import { officeUseRunReader } from '../office-use-writes.js';
import { HostTokenSigner, type DocumentActor } from '@keeco/document';
import { DocumentHostAttachments } from '../document-attachments.js';
import type { CatalogsScope } from './catalogs.js';

/** @internal */
export async function composeChannelsAndDocuments(d: CatalogsScope) {
  const {
    artifactMeta,
    artifacts,
    captureAccountPlugin,
    dbSchema,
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
  const channels = await assembleChannelAdapters({
    pool,
    runtime,
    secretsBox,
    dbSchema,
    captureAccountPlugin,
    ...(options.channelAdapters ? { channelAdapters: options.channelAdapters } : {})
  });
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
  const office = await assembleOffice({
    pool,
    runtime,
    monitor,
    documentStore,
    documentAttachments,
    skills,
    artifacts,
    runtimePluginControls,
    localTrustedExecutors,
    officeVersionPropagation: () => d.officeVersionPropagation,
    patches: config.composition.office,
    ...(runStore ? { readRun: officeUseRunReader(runStore) } : {})
  });
  d.officeFiber = office.officeFiber;
  d.officeHost = office.officeHost;
  d.officeRuntime = office.officeRuntime;
  return {
    ...channels,
    documentAttachments,
    documentHost,
    officeUseWrites: office.officeUseWrites,
    collaborationOfficeTarget: office.collaborationOfficeTarget
  };
}

/** @internal */
export type ChannelsAndDocumentsScope = CatalogsScope &
  Awaited<ReturnType<typeof composeChannelsAndDocuments>>;

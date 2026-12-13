import type { ArtifactService } from '@keeco/artifacts';
import type { Fiber } from '@keeco/cordis';
import type { MonitorService } from '@keeco/monitor';
import { builtinTemplateManifest } from '@keeco/office';
import {
  artifactTemplateBlobs,
  createDocumentOfficePlugin,
  membershipVisibleTenants,
  officeManagement,
  officeProjection,
  pgOfficeTemplateCatalog,
  type OfficeHost,
  type OfficePluginOptions
} from '@keeco/plugins/documents';
import type { SkillService } from '@keeco/plugins/skills';
import { pgTransaction, type createPool } from '@keeco/storage';
import type { DocumentHostAttachments } from '../../document-attachments.js';
import { followOfficeHost } from '../../office-host-follow.js';
import {
  OFFICE_DEPLOYMENT_INSTALLATION,
  createOfficePluginExecutorForHost,
  firstPartyOfficeAuthorizer,
  officeAttachmentsFromDocumentHost,
  officePluginGrantVerifier,
  type OfficeExecutorBinding
} from '../../office-invoker.js';
import type { PluginOperationExecutor } from '../../plugin-execution.js';
import type { PlatformRuntime } from '../../runtime.js';
import type { openRuntimePluginControls } from '../../runtime-plugin-management.js';

type Pool = ReturnType<typeof createPool>;
type DocumentStore = NonNullable<PlatformRuntime['context']['document']>['store'];
type OnHumanVersionCommitted = NonNullable<OfficePluginOptions['onHumanVersionCommitted']>;

export interface OfficeAssemblyDeps {
  readonly pool: Pool | null;
  readonly runtime: PlatformRuntime;
  readonly monitor: MonitorService;
  readonly documentStore: DocumentStore | null;
  readonly documentAttachments: DocumentHostAttachments | null;
  readonly skills: SkillService | null;
  readonly artifacts: ArtifactService | null;
  readonly runtimePluginControls: Awaited<ReturnType<typeof openRuntimePluginControls>> | null;
  readonly localTrustedExecutors: PluginOperationExecutor[];
  /** Late-bound: assigned inside the unified-session block far below. */
  readonly officeVersionPropagation: () => OnHumanVersionCommitted | null;
}

export interface OfficeAssembly {
  readonly officePluginOptions: OfficePluginOptions | null;
  readonly officeRuntime: OfficeExecutorBinding | null;
  readonly officeFiber: Fiber | null;
  readonly officeHost: OfficeHost | null;
}

/**
 * Office (P14-5b production wiring): executor for agent plugin.keeco-office
 * plus the frontend plugin-tool HTTP path. Requires the Document store and
 * the artifact plane; without either the HTTP invoker stays null (503).
 * B03/V86: the authorizer pins the deployment identity and re-checks host
 * liveness on every dispatch — a disposed Office fiber refuses further calls
 * instead of honoring a stale grant. It also admits the collaboration
 * target's server-minted `collaboration:<runId>` family, exactly like the
 * worker composition: the API's own dispatch loop executes native
 * collaboration Office runs in-process, and without the prefix every such
 * call is refused with permission_denied.
 */
export async function assembleOffice(deps: OfficeAssemblyDeps): Promise<OfficeAssembly> {
  const { pool, runtime, monitor, documentStore, documentAttachments } = deps;
  const { skills, artifacts, runtimePluginControls, localTrustedExecutors } = deps;
  let officeHost: OfficeHost | null = null;
  let officeFiber: Fiber | null = null;
  let officeRuntime: OfficeExecutorBinding | null = null;
  const officePluginOptions: OfficePluginOptions | null =
    documentStore !== null && documentAttachments !== null
      ? {
          store: documentStore,
          attachments: officeAttachmentsFromDocumentHost(documentAttachments),
          // US09→US11: a confirmed human version fans out to every session
          // holding the document (supersedes relation → stale dependent
          // verifications). Fires AFTER the durable commit and never fails
          // it; unwired (no session block yet) is a no-op.
          onHumanVersionCommitted: (commit) => {
            const propagate = deps.officeVersionPropagation();
            return propagate ? propagate(commit) : Promise.resolve();
          },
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
            isLive: () => officeHost !== null && !officeHost.released,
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
    officeFiber = await runtime.composition.mount(
      runtimePluginControls
        ? runtimePluginControls.registration('keeco.office', officeEntry)
        : officeEntry
    );
    officeHost = followOfficeHost(() => {
      try {
        return runtime.context.office ?? null;
      } catch {
        return null;
      }
    });
    officeRuntime = createOfficePluginExecutorForHost(officeHost);
    localTrustedExecutors.push(officeRuntime.executor);
  }
  return { officePluginOptions, officeRuntime, officeFiber, officeHost };
}

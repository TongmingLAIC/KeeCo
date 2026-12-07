import type { ArtifactService, PgArtifactMetaStore } from '@keeco/artifacts';
import type { AppConfig } from '@keeco/config';
import { documentModelOutputWriter, startMcpDshToolSync } from '@keeco/execution-plane';
import {
  INSTALLED_MCP_ACTION_PERMISSIONS,
  pgOwnsPersonalPluginPartition,
  type IdentityAuthorizationService
} from '@keeco/identity';
import type { MonitorService } from '@keeco/monitor';
import {
  InstalledMcpOwner,
  PgInstalledMcpStore,
  PgMcpInputDecisionStore,
  PgMcpIntentStore,
  createNodeProcessHost,
  type InstalledMcpPolicy
} from '@keeco/protocol-mcp';
import type { StandardPluginService } from '@keeco/plugin-platform';
import type { SecretsBox } from '@keeco/secrets';
import type { createPool } from '@keeco/storage';
import { DocumentHostAttachments } from '../../document-attachments.js';
import { McpInputDecisionRegistry } from '../../mcp-admin.js';
import { createMcpPluginExecutor } from '../../mcp-invoker.js';
import type { PluginOperationExecutor } from '../../plugin-execution.js';
import type { PlatformRuntime } from '../../runtime.js';
import type { ApiStartupCleanup } from '../../startup-cleanup.js';

type Pool = ReturnType<typeof createPool>;

const mcpOwnerCloseTimeoutMs = 5_000;

export interface McpAssemblyDeps {
  readonly pool: Pool | null;
  readonly config: AppConfig;
  readonly monitor: MonitorService;
  readonly startupCleanup: ApiStartupCleanup;
  readonly runtime: PlatformRuntime;
  readonly resourceAuthorization: IdentityAuthorizationService | null;
  readonly artifacts: ArtifactService | null;
  readonly artifactMeta: PgArtifactMetaStore | null;
  readonly secretsBox: SecretsBox | null;
  /** Late-bound: declared with the native run plane further below. */
  readonly nativeRunResolver: () => NonNullable<
    Parameters<typeof startMcpDshToolSync>[0]['runFor']
  >;
}

export interface McpAssembly {
  readonly standardPluginsRef: { current: StandardPluginService | null };
  readonly installedMcpStore: PgInstalledMcpStore | null;
  readonly mcpInputDecisions: McpInputDecisionRegistry | null;
  readonly installedMcp: InstalledMcpOwner | null;
}

/**
 * Installed MCP plane (B06/B09/V88/V89, round 25): the operator-approved
 * owner over the 0146-era stores, the elicitation decision port, and the DSH
 * tool sync that mirrors the owner's live tool catalog into the harness
 * generation's ToolRuntime — additions register, schema changes re-register
 * under a new capability identity, disconnects/withdrawals drop registrations.
 * Fail-closed when any authority is absent.
 */
export function assembleMcp(deps: McpAssemblyDeps): McpAssembly {
  const { pool, config, monitor, startupCleanup, runtime } = deps;
  const { resourceAuthorization, artifacts, artifactMeta, secretsBox } = deps;
  const mcpPolicy: InstalledMcpPolicy | null = resourceAuthorization
    ? {
        // Round 25 production wiring: the workspace dimension is a configured
        // deployment fact (config.runtime.workspaceId scopes every execution
        // principal in this profile), not a package/request claim; the actor
        // record carries the trusted subject. The owner still rejects any
        // principal whose tenant/subject disagree with the platform actor
        // (principal_mismatch), and source never participates in the approval
        // scope — no live request channel exists at startup resume, so the
        // server-internal derivation claims 'trusted-local', never a session.
        activationPrincipal: (context) =>
          Promise.resolve({
            tenantId: context.actor.tenantId,
            workspaceId: config.runtime.workspaceId,
            subjectId: context.actor.subjectId,
            subjectKind: context.actor.subjectKind,
            source: 'trusted-local'
          }),
        authorize: async ({ principal, operation }) => {
          if (
            principal.subjectKind === 'user' &&
            pool &&
            (await pgOwnsPersonalPluginPartition(pool, {
              tenantId: principal.tenantId,
              userId: principal.subjectId
            }))
          )
            return true;
          return resourceAuthorization
            .authorize({
              subjectId: principal.subjectId,
              subjectKind: principal.subjectKind,
              scope: { kind: 'tenant', tenantId: principal.tenantId },
              permission: INSTALLED_MCP_ACTION_PERMISSIONS[operation]
            })
            .then((decision) => decision.allowed);
        }
      }
    : null;
  // Late-bound delegate (InstalledMcpOptions contract): the owner is a
  // StandardPluginService option, yet reads the service back for inspect /
  // authorizeComponent. The ref is assigned synchronously below, before any
  // owner operation can run.
  const standardPluginsRef: McpAssembly['standardPluginsRef'] = { current: null };
  // Hoisted (round 25): the MCP admin HTTP surface lists approvals through the
  // SAME store instance the owner writes.
  const installedMcpStore = pool ? new PgInstalledMcpStore(pool) : null;
  // Elicitation decision port (round 25): parks peer input requests until an
  // authorized operator settles them over HTTP; fail-closed when absent.
  const mcpInputDecisions = installedMcpStore
    ? new McpInputDecisionRegistry(64, new PgMcpInputDecisionStore(pool!))
    : null;
  if (mcpInputDecisions)
    startupCleanup.borrow('mcp-input-decisions', () => mcpInputDecisions.close());
  // B06/V88: catalog-change notifications kick the DSH tool sync the moment
  // the owner observably withdraws or changes a served tool set — the sync
  // stops being poll-only for exactly the events the owner knows about.
  const mcpCatalogChanged: { current: () => void } = { current: () => undefined };
  const installedMcp =
    pool && installedMcpStore && artifacts && secretsBox && mcpPolicy && mcpInputDecisions
      ? new InstalledMcpOwner({
          store: installedMcpStore,
          platform: {
            inspect: (actor, id) => {
              const service = standardPluginsRef.current;
              if (!service) throw new Error('Standard plugin service is not assembled');
              return service.inspect(actor, id);
            },
            authorizeComponent: (actor, id, componentId, expected, digest) => {
              const service = standardPluginsRef.current;
              if (!service) throw new Error('Standard plugin service is not assembled');
              return service.authorizeComponent(actor, id, componentId, expected, digest);
            }
          },
          artifacts,
          policy: mcpPolicy,
          secrets: secretsBox,
          intents: new PgMcpIntentStore(pool),
          decisions: mcpInputDecisions,
          // B06/V89: the composition root's stdio process owner. Only the
          // operator-approved executables below can ever spawn; everything
          // else refuses ('executable_not_approved'), never a silent miss.
          host: createNodeProcessHost({
            executables: Object.fromEntries(
              (config.mcp?.executables ?? []).map((executable) => [
                executable.id,
                { entry: executable.entry, args: executable.args }
              ])
            ),
            killGraceMs: 5_000,
            onDiagnostic: (event) =>
              monitor.record({
                layer: 'L3',
                level: 'warn',
                component: 'protocol-mcp',
                name: `installed_mcp.process_host.${event.name}`,
                message: event.message
              })
          }),
          limits: { closeTimeoutMs: mcpOwnerCloseTimeoutMs },
          ownerLeaseTtlMs: 30_000,
          ownerLeaseRenewMs: 5_000,
          onCatalogChange: () => mcpCatalogChanged.current(),
          onOwnerDiagnostic: (event) => {
            monitor.record({
              layer: 'L3',
              level: event.name === 'lease_renew_failed' ? 'warn' : 'error',
              component: 'protocol-mcp',
              name: `installed_mcp.${event.name}`,
              message: `${event.bindingId} (tenant ${event.tenantId}): ${event.message}`
            });
          }
        })
      : null;
  if (installedMcp) startupCleanup.borrow('installed-mcp', () => installedMcp.close());
  // B06/B09: mirror the installed MCP owner's live tool catalog into the
  // harness generation's ToolRuntime — additions register, schema changes
  // re-register under a new capability identity, disconnects/withdrawals
  // drop registrations. Resources/prompts stay explicitly unsupported.
  if (installedMcp) {
    const mcpDshSync = startMcpDshToolSync({
      owner: installedMcp,
      writeMedia: documentModelOutputWriter(
        artifacts && artifactMeta ? new DocumentHostAttachments(artifacts, artifactMeta) : undefined
      ),
      runFor: (input) => deps.nativeRunResolver()(input),
      register: (definitions) => runtime.harness.registerCapabilityTools(definitions),
      onError: (error) =>
        monitor.record({
          layer: 'L3',
          level: 'error',
          component: 'protocol-mcp',
          name: 'installed_mcp.tool_sync_failed',
          message: error instanceof Error ? error.message : String(error)
        }),
      pollMs: 5_000
    });
    mcpCatalogChanged.current = () => mcpDshSync.resync();
    startupCleanup.borrow('mcp-dsh-sync', async () => mcpDshSync.stop());
  }
  return { standardPluginsRef, installedMcpStore, mcpInputDecisions, installedMcp };
}

/**
 * MCP executors (P25d, round-22): one executor per operator-declared served
 * package (config.mcp.servedPackages), registered BEFORE createPluginTarget
 * snapshots the registry. Operations are a live projection of approved, ready
 * components — an unapproved package declares the capability with zero
 * operations. Resume re-verifies bindings a previous process suspended
 * cleanly; per-binding failures are reported, never thrown into startup.
 */
export async function registerInstalledMcpExecutors(deps: {
  readonly installedMcp: InstalledMcpOwner;
  readonly config: AppConfig;
  readonly monitor: MonitorService;
  readonly localTrustedExecutors: PluginOperationExecutor[];
}): Promise<void> {
  const { installedMcp, config, monitor, localTrustedExecutors } = deps;
  for (const packageKey of new Set(config.mcp?.servedPackages ?? [])) {
    localTrustedExecutors.push(
      createMcpPluginExecutor({ owner: installedMcp, pluginKey: packageKey }).executor
    );
  }
  const resumed = await installedMcp.resumeRecoverable();
  for (const failure of resumed.failed) {
    monitor.record({
      layer: 'L3',
      level: 'error',
      component: 'protocol-mcp',
      name: 'installed_mcp.resume_failed',
      message: `installed MCP binding ${failure.id} (tenant ${failure.tenantId}) failed to resume: ${failure.code}`
    });
  }
}

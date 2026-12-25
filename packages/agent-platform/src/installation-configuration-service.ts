import { AgentPlatformError } from './types.js';
import type { AgentPlatformStore } from './store.js';
import {
  assertStoredInstallationConfiguration,
  installationConfigurationDigest,
  normalizeInstallationConfiguration,
  virtualInstallationConfiguration,
  type InstallationConfigurationBinding,
  type InstallationDesiredConfigurationRecord
} from './installation-configuration.js';
import {
  decodePackageManifest,
  type PackageOperatorConfigDeclaration
} from './package-manifest.js';
import type { AgentRevisionRecord } from './types.js';

/**
 * Installation desired-configuration service (P12c batch 6 b-4e), ported from
 * the legacy Go `agent/service/installation_configuration.go` Get/Upsert half:
 * resolveTarget (installation → active release → revision → artifact
 * operation → artifact manifest), Get with the virtual-generation-0 fallback,
 * and Upsert with normalize + generation CAS.
 *
 * Documented platform deviations:
 * - the legacy `recordAudit` append (agent.installation.configuration.updated)
 *   has no audit facility in this profile — persistence is a single atomic
 *   generation-guarded put;
 * - a release whose revision row or revision digest no longer matches answers
 *   404 agent_revision_not_found (the legacy JOIN simply stops matching);
 * - there is no external port on this plane: manifest decoding is local, so
 *   the legacy 503 installation_configuration_unavailable branch (missing
 *   store port) cannot fire once the service is constructed.
 */

export interface InstallationConfigurationActor {
  readonly tenantId: string;
  readonly userId: string;
}

export interface InstallationConfigurationTarget {
  readonly installationId: string;
  readonly environmentId: string;
}

export interface UpdateInstallationConfigurationCommand {
  readonly installationId: string;
  readonly environmentId: string;
  readonly expectedGeneration: number;
  readonly configuration: readonly InstallationConfigurationBinding[];
}

export interface InstallationConfigurationView {
  readonly desired: InstallationDesiredConfigurationRecord;
  readonly schema: readonly PackageOperatorConfigDeclaration[];
}

export interface InstallationConfigurationServiceOptions {
  readonly now?: () => Date;
}

/** Legacy resolveTarget result: the manifest operatorConfig schema. */
interface ResolvedInstallationTarget {
  readonly schema: readonly PackageOperatorConfigDeclaration[];
}

/** Legacy findArtifactOperation: an ArtifactExecution node carries the runtime artifact. */
function hasArtifactOperation(revision: AgentRevisionRecord): boolean {
  return revision.canonicalSpec.graph.nodes.some(
    (node) => node.kind === 'ArtifactExecution' && node.config['artifactExecution'] != null
  );
}

export class InstallationConfigurationService {
  private readonly now: () => Date;

  constructor(
    private readonly store: AgentPlatformStore,
    options: InstallationConfigurationServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /** Legacy GetInstallationConfiguration. */
  async getInstallationConfiguration(
    actor: InstallationConfigurationActor,
    target: InstallationConfigurationTarget
  ): Promise<InstallationConfigurationView> {
    const resolved = await this.resolveTarget(actor, target);
    const stored = await this.store.getInstallationConfiguration(
      actor.tenantId,
      target.installationId,
      target.environmentId
    );
    const desired =
      stored ??
      virtualInstallationConfiguration(actor.tenantId, target.installationId, target.environmentId);
    assertStoredInstallationConfiguration(
      desired,
      actor.tenantId,
      target.installationId,
      target.environmentId
    );
    return { desired, schema: resolved.schema };
  }

  /** Legacy UpsertInstallationConfiguration. */
  async updateInstallationConfiguration(
    actor: InstallationConfigurationActor,
    command: UpdateInstallationConfigurationCommand
  ): Promise<InstallationConfigurationView> {
    const installationId = command.installationId.trim();
    const environmentId = command.environmentId.trim();
    if (installationId === '' || environmentId === '' || command.expectedGeneration < 0)
      throw new AgentPlatformError(
        'installation_configuration_target_invalid',
        'installationId, environmentId and a non-negative expectedGeneration are required.'
      );
    const resolved = await this.resolveTarget(actor, { installationId, environmentId });
    const bindings = normalizeInstallationConfiguration(command.configuration, resolved.schema);
    const base = {
      installationId,
      environmentId,
      configuration: bindings
    };
    const now = this.now();
    const stored = await this.store.getInstallationConfiguration(
      actor.tenantId,
      installationId,
      environmentId
    );
    const desired: InstallationDesiredConfigurationRecord = {
      tenantId: actor.tenantId,
      installationId,
      environmentId,
      generation: command.expectedGeneration + 1,
      specDigest: installationConfigurationDigest(base),
      configuration: bindings,
      createdBy: stored?.createdBy ?? actor.userId,
      updatedBy: actor.userId,
      createdAt: stored?.createdAt ?? now,
      updatedAt: now
    };
    await this.store.putInstallationConfiguration(desired, command.expectedGeneration);
    const replay = await this.store.getInstallationConfiguration(
      actor.tenantId,
      installationId,
      environmentId
    );
    if (!replay)
      throw new AgentPlatformError(
        'installation_configuration_corrupt',
        'Installation desired configuration replay lookup failed.'
      );
    assertStoredInstallationConfiguration(replay, actor.tenantId, installationId, environmentId);
    return { desired: replay, schema: resolved.schema };
  }

  /** Legacy resolveTarget: installation → active release → revision → artifact manifest. */
  private async resolveTarget(
    actor: InstallationConfigurationActor,
    target: InstallationConfigurationTarget
  ): Promise<ResolvedInstallationTarget> {
    const installationId = target.installationId.trim();
    const environmentId = target.environmentId.trim();
    if (installationId === '' || environmentId === '')
      throw new AgentPlatformError(
        'installation_configuration_target_invalid',
        'installationId and environmentId are required.'
      );
    const installation = await this.store.getInstallationById(actor.tenantId, installationId);
    if (!installation)
      throw new AgentPlatformError('agent_installation_not_found', 'installation not found');
    const release = await this.store.getRelease(actor.tenantId, installation.releaseId);
    if (!release)
      throw new AgentPlatformError('agent_release_not_found', 'agent release not found');
    const revocation = await this.store.getRevocationForRelease(actor.tenantId, release.id);
    if (revocation)
      throw new AgentPlatformError('agent_release_not_found', 'agent release not found');
    const revision = await this.store.getRevision(actor.tenantId, release.revisionId);
    if (!revision || revision.revisionDigest !== release.revisionDigest)
      throw new AgentPlatformError('agent_revision_not_found', 'agent revision not found');
    if (!hasArtifactOperation(revision))
      throw new AgentPlatformError(
        'installation_configuration_not_supported',
        'The installed revision does not execute a runtime artifact.'
      );
    const artifact = revision.candidateId
      ? await this.store.getCandidateArtifactRevision(actor.tenantId, revision.candidateId)
      : null;
    if (!artifact)
      throw new AgentPlatformError('artifact_revision_not_found', 'artifact revision not found');
    let manifest;
    try {
      manifest = decodePackageManifest(artifact.runtimeManifest);
    } catch {
      throw new AgentPlatformError(
        'installation_manifest_invalid',
        'The installed artifact runtime manifest is not decodable.'
      );
    }
    if (manifest.digest !== artifact.manifestDigest)
      throw new AgentPlatformError(
        'installation_manifest_digest_mismatch',
        'The installed artifact manifest digest does not match its recorded digest.'
      );
    return { schema: manifest.operatorConfig };
  }
}

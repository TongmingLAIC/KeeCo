import { canUseBoundResources, toolResource } from './enterprise-tool-access.js';
import { assetLocalization } from '@keeco/contracts';
import { readResourceIdentity, type UserRecord } from '@keeco/identity';
import type { Pool } from 'pg';
import type { StandardPluginService } from '@keeco/plugin-platform';
import type { AgentLifecycleService, CandidateConfigurationService } from '@keeco/plugins/agents';
import { AgentPlatformError, isGraphAgentSpec } from '@keeco/plugins/agents';
import {
  assertExecutableGraphPlan,
  compileSealedPlan,
  graphRuntimeRequirements
} from './harness/workflow-runtime.js';
import {
  instructionEntryDigest,
  skillPublicationDigest,
  type SkillArtifactAccess,
  type SkillArtifactByteStream,
  type SkillService
} from '@keeco/plugins/skills';
import {
  type AccountAuthority,
  type AgentPinAuthority,
  type InstalledReleaseView,
  type ReleaseConfigurationView,
  type SkillAuthority
} from '@keeco/agent-runtime';

/**
 * E01 execution-binding DOMAIN ADAPTERS (O06: moved from apps/api so the API
 * composition root and the independent worker assemble the SAME admission
 * semantics from one module — the worker consumes these via core imports,
 * never through an app-to-app import). The compile/admission logic itself is
 * ExecutionBindingAuthority in @keeco/agent-runtime; these adapters only turn
 * the owning domains' READ services into the authority's structural ports:
 * identity → account liveness, agent lifecycle + candidate configuration →
 * release pins, model-gateway → authorized resolution, skills → verified
 * revisions, plugin-platform → live installations.
 *
 * Fail-closed everywhere: a missing authority refuses its runs; the echo dev
 * stand-in exists only in the trusted-local profile (no identity, no resolver).
 */

/** IdentityService satisfies AccountAuthority structurally (userById → status). */
export function accountAuthorityOf(
  identity: {
    userById(userId: string): Promise<UserRecord | null>;
  },
  pool?: Pool | null
): AccountAuthority {
  return {
    userById: (id) => identity.userById(id),
    ...(pool
      ? {
          resourcesAvailable: (principal, resources) =>
            canUseBoundResources(pool, principal, resources),
          async toolAvailable(principal, pin) {
            if (
              !pin.plugin &&
              !pin.workflow &&
              !pin.component &&
              !pin.connector?.storeBinding &&
              !pin.cordis
            )
              return true;
            const resource = toolResource(pin.capability, pin);
            if (!resource) return false;
            return canUseBoundResources(pool, principal, [resource]);
          }
        }
      : {}),
    resourceProofActive: async (principal) =>
      Boolean(
        pool &&
        principal.accountAuthentication &&
        (await readResourceIdentity(pool, {
          account: principal.accountAuthentication,
          user: { id: principal.subject.id, tenantId: principal.tenantId }
        }))
      )
  };
}

// ---------------------------------------------------------------------------
// E01 round-9: scope-aware service-account liveness
// ---------------------------------------------------------------------------

/**
 * The account facts the runtime's machine revalidation needs — identity's
 * `ServiceAccountPrincipal` (from `ServiceAccountAuthority.read`) satisfies
 * this structurally as-is; declared locally so this adapter does not depend
 * on the runtime package's type names being current in dist.
 */
export interface ServiceAccountLivenessFacts {
  readonly status: string;
  readonly scopes: readonly string[];
  readonly endpointScope: readonly string[];
  readonly modelScope: readonly string[];
  readonly workspaceScope: readonly string[];
  readonly ipAllowlist: readonly string[];
}

/** The view shape of `@keeco/agent-runtime`'s scope-aware services port. */
export interface ServiceAccountLivenessPort {
  read(query: {
    readonly tenantId: string;
    readonly subjectId: string;
  }): Promise<ServiceAccountLivenessFacts | null>;
  isCredentialActive(input: {
    readonly tenantId: string;
    readonly subjectId: string;
    readonly credentialRef: string;
  }): Promise<boolean>;
}

/**
 * Composes the C3 services port from the two owning domains' read surfaces:
 * identity's `ServiceAccountAuthority` (scope-aware, same-tenant account
 * facts, re-read per call) and the gateway key store's tenant-scoped
 * `findById` (credential liveness by the binding's sealed NON-SECRET key
 * reference — the plaintext token is never stored, so liveness is proven by
 * the row, not by re-verifying a secret). A key counts as live while it is
 * active, unrevoked, unexpired and still bound to the SAME account; a
 * rotation-due key stays live through its overlap window (P01c rotation
 * semantics — the sweeper revokes it when the window passes).
 */
export function serviceAccountLivenessAuthorityOf(
  accounts: {
    read(query: {
      readonly tenantId: string;
      readonly subjectId: string;
    }): Promise<ServiceAccountLivenessFacts | null>;
  },
  keys: {
    findById(
      tenantId: string,
      id: string
    ): Promise<
      | {
          readonly status: string;
          readonly revokedAt: string | null;
          readonly expiresAt: string | null;
          readonly serviceAccountId?: string | null;
        }
      | undefined
    >;
  },
  now: () => Date = () => new Date()
): ServiceAccountLivenessPort {
  return {
    read: (query) => accounts.read(query),
    async isCredentialActive({ tenantId, subjectId, credentialRef }) {
      const key = await keys.findById(tenantId, credentialRef);
      if (!key || key.serviceAccountId !== subjectId) return false;
      if (key.status !== 'active' || key.revokedAt !== null) return false;
      if (key.expiresAt !== null && Date.parse(key.expiresAt) <= now().getTime()) return false;
      return true;
    }
  };
}

/**
 * Agent-platform adapter: the lifecycle service proves the installation →
 * release → revision → candidate → decision chain (honoring the installation's
 * releaseId pin); the candidate-configuration service supplies the durable
 * release configuration (model/skill/plugin pins) when one exists.
 */
export type InstalledAgentRuntimeResolution = Awaited<
  ReturnType<AgentLifecycleService['resolveReleaseConfig']>
> & {
  installation: InstalledReleaseView['installation'];
  configurationActor: string;
  storeInstallation: NonNullable<InstalledReleaseView['storeInstallation']>;
  installedSkills: NonNullable<InstalledReleaseView['installedSkills']>;
};
export interface InstalledAgentRuntime {
  resolve(
    input: Parameters<AgentPinAuthority['resolveInstalledRelease']>[0]
  ): Promise<InstalledAgentRuntimeResolution | null>;
  withBindingCommitGuard: NonNullable<AgentPinAuthority['withBindingCommitGuard']>;
}

export function agentPinAuthorityOf(
  lifecycle: AgentLifecycleService,
  configurations: CandidateConfigurationService | null,
  /** T5: sandbox lane facts for sandbox-pinned executionRequirements. */
  sandbox?: import('./harness/workflow-runtime.js').SandboxLaneResolver | null,
  workflows?: () => Pick<
    import('./harness/workflow-runtime.js').PgWorkflowRuntime,
    'admitProduction' | 'admitProductionRevision'
  > | null,
  installed?: InstalledAgentRuntime
): AgentPinAuthority {
  return {
    ...(installed
      ? { withBindingCommitGuard: installed.withBindingCommitGuard.bind(installed) }
      : {}),
    async resolveInstalledRelease(input) {
      const { tenantId, agentId, workflowPins } = input;
      const runtime = installed ? await installed.resolve(input) : null;
      if (input.pinned?.storeInstallation && !runtime)
        throw new AgentPlatformError('agent_binding_drift', 'Installed Agent runtime unavailable');
      let resolved: Awaited<ReturnType<AgentLifecycleService['resolveReleaseConfig']>> & {
        installation: InstalledReleaseView['installation'];
        configurationActor: string;
      };
      if (runtime) resolved = runtime;
      else {
        const legacy = await lifecycle.resolveInstalledConfig({
          tenantId,
          agentId,
          allowGraph: true,
          ...(input.pinned ? { retainedReleaseId: input.pinned.releaseId } : {}),
          ...(input.principal
            ? {
                personalUseBy:
                  input.principal.subject.kind === 'user' ? input.principal.subject.id : null
              }
            : {})
        });
        resolved = { ...legacy, configurationActor: legacy.installation.installedBy };
      }
      if (input.installationId && resolved.installation.id !== input.installationId)
        throw new AgentPlatformError(
          'agent_binding_drift',
          'The selected installation does not match'
        );
      // Graph facts are explicit in the binding. AgentRunService refuses
      // submission without its graph port, so the normal loop cannot silently
      // interpret this publication as a plain prompt.
      const graphSpec = isGraphAgentSpec(resolved.canonicalSpec) ? resolved.canonicalSpec : null;
      if (!graphSpec && resolved.canonicalSpec.graph.nodes.length)
        throw new AgentPlatformError(
          'agent_graph_unsupported',
          'Legacy graph definition is not executable'
        );
      const plan = graphSpec ? compileSealedPlan(graphSpec) : null;
      if (plan) assertExecutableGraphPlan(plan);
      let configuration: ReleaseConfigurationView | null = null;
      if (configurations && resolved.revision.candidateId !== null) {
        try {
          const row = await configurations.getCandidateConfiguration(
            { tenantId, userId: resolved.configurationActor },
            agentId,
            resolved.revision.candidateId
          );
          configuration = {
            models: row.models.map((model) => ({
              ...(model.routing ? { routing: model.routing } : {}),
              dependencyId: model.dependencyId,
              modelId: model.modelId,
              revisionDigest: model.revisionDigest,
              modelCatalogId: model.catalogId,
              routeId: model.providerRouteId,
              providerId: model.providerId,
              routeProtocol: model.upstreamProtocol,
              upstreamModelId: model.upstreamModelId,
              providerBaseUrl: model.baseUrl
            })),
            skills: row.dependencies
              .filter((dep) => dep.kind === 'skill')
              .map((dep) => ({
                dependencyId: dep.id,
                revisionId: dep.revisionId,
                revisionDigest: dep.revisionDigest
              })),
            plugins: row.plugins.map((pin) => ({
              bindingId: pin.bindingId,
              dependencyId: pin.dependencyId,
              pluginKey: pin.pluginKey,
              resolutionDigest: pin.resolutionDigest,
              definitionRevisionDigest: pin.definitionRevisionDigest,
              allowedOperations: [...pin.allowedOperations],
              provider: {
                definitionRevisionDigest: pin.definitionRevisionDigest,
                providerRevisionId: pin.providerRevisionId,
                providerRevisionDigest: pin.providerRevisionDigest,
                kind: pin.providerKind,
                protocol: pin.providerProtocol,
                sourceId: pin.sourceId,
                sourceRevisionId: pin.sourceRevisionId,
                sourceRevisionDigest: pin.sourceRevisionDigest,
                interfaceSchemaDigest: pin.interfaceSchemaDigest,
                policyDigest: pin.policyDigest
              }
            }))
          };
        } catch (error) {
          // No durable closure yet is an honest null; any other read failure
          // propagates and fails closed in the authority.
          if ((error as { code?: unknown }).code !== 'candidate_configuration_not_found')
            throw error;
        }
      }
      if (graphSpec?.workflowId && workflowPins?.length === 0) {
        // An explicit tool subset may omit the workflow for this run.
        if (configuration) configuration = { ...configuration, workflows: [] };
      } else if (graphSpec?.workflowId) {
        const runtime = workflows?.();
        if (!runtime || !configuration) throw new Error('工作流执行服务或发布配置不可用');
        const pinned = workflowPins?.[0];
        if (
          workflowPins &&
          (workflowPins.length !== 1 || pinned?.workflowId !== graphSpec.workflowId)
        )
          throw new Error('工作流绑定与智能体发布配置不一致');
        const admitted = pinned
          ? await runtime.admitProductionRevision(tenantId, pinned.runtimeRevisionId)
          : await runtime.admitProduction(tenantId, graphSpec.workflowId);
        if (
          admitted.workflowId !== graphSpec.workflowId ||
          (pinned &&
            (admitted.runtimeRevisionDigest !== pinned.runtimeRevisionDigest ||
              admitted.workflowPlanDigest !== pinned.workflowPlanDigest))
        )
          throw new Error('固定的工作流版本已失效');
        configuration = { ...configuration, workflows: [admitted] };
      } else if (workflowPins?.length) throw new Error('发布配置未授权工作流');
      return {
        ...(runtime
          ? {
              storeInstallation: runtime.storeInstallation,
              installedSkills: runtime.installedSkills
            }
          : {}),
        ...(resolved.release.audience === 'personal'
          ? { resource: { kind: 'personal' as const } }
          : {}),
        installation: resolved.installation,
        release: resolved.release,
        revision: resolved.revision,
        candidate: resolved.candidate,
        decision: resolved.decision,
        spec: resolved.canonicalSpec,
        configuration,
        ...(plan && graphSpec
          ? {
              graph: {
                plan,
                artifactRevisionDigest: resolved.revision.revisionDigest,
                runtimeRequirements: graphRuntimeRequirements(
                  graphSpec.executionRequirements,
                  sandbox
                )
              }
            }
          : {})
      };
    }
  };
}

/**
 * Model-gateway adapter: one authorized resolution + the principal's default
 * identifier. Without a credential resolver the adapter REFUSES resolution —
 * a sealed model fact that could never be decrypted must not exist.
 *
 * Phase 5d (2026-10-23): the implementation moved verbatim to
 * `model-authority.ts` (over `@keeco/model-gateway/portable`) so the mobile
 * trusted bundle composes the SAME authority without this module's Node-only
 * siblings; re-exported here so every existing import path keeps working.
 */
export { modelAuthorityOf } from './model-authority.js';

/**
 * E01 round-6 — artifacts adapter for the skills domain's narrow byte-read
 * port: a logical skill reference is authorized by THIS tenant's own live
 * artifact record (status-gated, digest-keyed), and bytes are opened only by
 * that record's tenant-scoped id. The port never sees a raw blob key, so the
 * caller can never turn a content digest into a read without the tenant's
 * resource proof; content-addressed blobs still dedupe physically across
 * tenants — every logical reference carries its own authorization.
 *
 * E01 round-7: the open goes through ArtifactService.openReader, so the read's
 * cancellation signal reaches the BYTE-IO OWNER (a pending pull is destroyed
 * at the source, not merely checked between pulls) and the returned stream's
 * close() is the confirmed release contract the skills read loop relies on.
 */
export function artifactsSkillAccess(service: {
  findLiveByDigest(
    tenantId: string,
    digest: string
  ): Promise<{
    id: string;
    digest: string | null;
    sizeBytes: number;
    status: string;
  } | null>;
  openReader(
    tenantId: string,
    id: string,
    context?: { signal?: AbortSignal }
  ): Promise<{ reader: SkillArtifactByteStream }>;
}): SkillArtifactAccess {
  return {
    async liveArtifactByDigest(tenantId, contentDigest) {
      const record = await service.findLiveByDigest(tenantId, contentDigest);
      return record
        ? {
            artifactId: record.id,
            digest: record.digest,
            sizeBytes: record.sizeBytes,
            status: record.status
          }
        : null;
    },
    async openArtifact(tenantId, artifactId, context) {
      const signal = context?.signal;
      const opened = await service.openReader(tenantId, artifactId, {
        ...(signal ? { signal } : {})
      });
      return opened.reader;
    }
  };
}

/**
 * Skills adapter: revision liveness + digests, and the VERIFIED instruction
 * content. The byte-read rule itself lives in the skills
 * domain (`SkillService.readInstruction` → `readInstructionDocument`):
 * v1 renders and digest-matches the inline template; v2 reads the entry
 * bytes ONLY through this tenant's live artifact record (resource proof),
 * with the declared size and the domain cap enforced in flight and the
 * sha256 content digest verified before any text is returned — 'ready'
 * metadata never substitutes for authorized, readable, matching bytes.
 * Code-carrying failures ('skill_revoked' / 'skill_bytes_missing') let the
 * authority refuse with the precise vocabulary.
 */
function pluginKeysOf(manifest: unknown): string[] {
  if (manifest === null || typeof manifest !== 'object' || !('pluginKeys' in manifest)) return [];
  const keys = manifest.pluginKeys;
  return Array.isArray(keys) && keys.every((key) => typeof key === 'string') ? keys : [];
}

const standardSkillKey = /^standard\.[0-9a-f]{64}$/;

export function skillAuthorityOf(
  service: SkillService,
  installations?: Pick<SkillAuthority, 'resolveInstallation' | 'assertInstallation'>,
  standard?: StandardPluginService | null
): SkillAuthority {
  return {
    ...(standard
      ? {
          assertStandardRevision: (principal, revisionId) =>
            standard.authorizeSkillRevision(
              {
                tenantId: principal.tenantId,
                subjectId: principal.subject.id,
                subjectKind: principal.subject.kind
              },
              principal.workspaceId,
              revisionId
            )
        }
      : {}),
    ...(installations?.resolveInstallation
      ? {
          resolveInstallation: (principal, id, skillId, installationRevisionId) =>
            installations.resolveInstallation!(principal, id, skillId, installationRevisionId)
        }
      : {}),
    ...(installations?.assertInstallation
      ? {
          assertInstallation: (principal, pin) => installations.assertInstallation!(principal, pin)
        }
      : {}),
    async getRevision(tenantId, revisionId) {
      const revision = await service.getRevision(tenantId, revisionId);
      const entryContentDigest = instructionEntryDigest(revision.manifest);
      // B07/V92: the owning skill's lifecycle status reaches the authority —
      // archive withdraws the skill from NEW seals (existing pins freeze).
      const skill = await service.getSkill(tenantId, { id: revision.skillId });
      const pluginKeys = pluginKeysOf(revision.manifest);
      return {
        ...assetLocalization(revision.manifest),
        ...(pluginKeys.length > 0 ? { pluginKeys } : {}),
        skillId: revision.skillId,
        status: revision.status,
        revoked: revision.revoked,
        skillStatus: skill.status,
        ...(revision.externalSource
          ? {
              sourceTrust: 'external' as const,
              storePublication: {
                itemId: revision.externalSource.itemId,
                versionId: revision.externalSource.versionId,
                artifactDigest: revision.externalSource.artifactDigest
              }
            }
          : standardSkillKey.test(skill.key)
            ? { sourceTrust: 'external' as const, standardPlugin: true as const }
            : revision.importedSource || skill.key.startsWith('linkee.')
              ? { sourceTrust: 'hub' as const }
              : {}),
        sourceDigest: revision.sourceDigest,
        manifestDigest: revision.manifestDigest,
        entryContentDigest,
        publicationDigest:
          revision.manifestDigest && entryContentDigest
            ? skillPublicationDigest({
                tenantId,
                skillId: revision.skillId,
                revisionId: revision.id,
                sourceDigest: revision.sourceDigest,
                manifestDigest: revision.manifestDigest,
                entryContentDigest
              })
            : null
      };
    },
    async getReference(tenantId, revisionId, path, context) {
      const document = await service.readInstruction(tenantId, revisionId, { ...context, path });
      return {
        text: document.text,
        path: document.entry.path,
        contentDigest: document.entry.contentDigest,
        manifestDigest: document.manifestDigest
      };
    },
    async getInstruction(tenantId, revisionId, context) {
      // E01 round-7: the dispatch-time cancellation signal rides the adapter
      // into the domain read — run advancement that is canceled mid-assembly
      // ends the byte read at its owner instead of losing the cancel here.
      // B07/V92: a sealed pin's digests ride along the same way — the domain
      // serves the frozen bytes of a since-revoked revision when (and only
      // when) they still match the pin exactly.
      const signal = context?.signal;
      const pinned = context?.pinned;
      const document = await service.readInstruction(tenantId, revisionId, {
        ...(signal ? { signal } : {}),
        ...(pinned ? { pinned } : {})
      });
      const revision = await service.getRevision(tenantId, revisionId);
      const skill = await service.getSkill(tenantId, { id: revision.skillId });
      return {
        ...(revision.externalSource || standardSkillKey.test(skill.key)
          ? { sourceTrust: 'external' as const }
          : revision.importedSource || skill.key.startsWith('linkee.')
            ? { sourceTrust: 'hub' as const }
            : {}),
        manifestDigest: document.manifestDigest,
        entryContentDigest: document.entry.contentDigest,
        schemaVersion: document.schemaVersion,
        text: document.text
      };
    }
  };
}

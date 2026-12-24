import { newEntityId } from '@keeco/ids';
import type {
  AuthorizationRequest,
  Decision,
  Principal,
  ResourceAuthority,
  AuthorizationBasisRef
} from '@keeco/contracts';
import {
  authorizationRequestDigest,
  authorizationSnapshotDigest,
  type ResourceEvaluator
} from '@keeco/identity';
import { agentCreationBasis, type AgentCreationEvidence } from './creation-evidence.js';
import { readCandidateSourceChain } from './candidate-source.js';
import { verifyNativeCandidate, NATIVE_ARTIFACT_DEPENDENCY } from './native-build.js';
import { decisionLive } from './lifecycle.js';
import { verifyAdmissionProof } from './admission-proof.js';
import type { AgentPlatformStore } from './store.js';
import type { AgentRecord } from './types.js';
import {
  AGENT_SERVICE_LICENSE_RESOURCE,
  serviceLicenseCovers,
  assertServiceLicenseReplacement,
  serviceLicenseUseSchema,
  serviceLicenseReplacementSchema,
  serviceLicenseIssuanceSchema,
  licensePrincipalSubject,
  type AgentServiceLicense
} from './service-license.js';
import {
  assertServiceLicenseDelegation,
  readServiceLicenseChain,
  serviceLicenseBasis
} from './service-license-delegation.js';

/** Supplied by the original resource/identity directory, never by package metadata or HTTP. */
export interface AgentLicenseAuthority {
  /** Current calling identity from its existing authority, independent of source management. */
  active(principal: Principal): Promise<boolean>;
  /** Current issuer status from its authority; absent adapters cannot enable sublicensing. */
  activeIssuer?(license: AgentServiceLicense): Promise<boolean>;
  authorize(principal: Principal, agent: AgentRecord): Promise<boolean>;
  owner(
    creation: AgentCreationEvidence,
    agent: AgentRecord
  ): Promise<{ kind: 'account' | 'local-owner' | 'enterprise'; id: string } | null>;
}
const policy = 'agent-service-license-authority-v2';

/** One evaluator in ctx.authorization; no independent authorization service or grant cache. */
export class AgentPublicationPermissionEvaluator implements ResourceEvaluator {
  readonly evidenceRequired = true;
  constructor(
    private readonly store: AgentPlatformStore,
    readonly authority: ResourceAuthority,
    private readonly ownership: AgentLicenseAuthority,
    private readonly now: () => Date = () => new Date()
  ) {}
  async evaluate(request: AuthorizationRequest): Promise<Decision> {
    request = structuredClone(request);
    let denyBasis: AuthorizationBasisRef[] = [];
    const deny = (reason: string): Decision => ({
      effect: 'deny',
      decisionId: newEntityId(),
      reason,
      ...(denyBasis.length
        ? {
            evidence: {
              schemaVersion: 1 as const,
              basis: denyBasis,
              confirmedScopeDigest: authorizationRequestDigest(request),
              policyVersion: policy
            }
          }
        : {})
    });
    if (
      request.resource.type !== AGENT_SERVICE_LICENSE_RESOURCE ||
      ![
        'agent.service-license.issue',
        'agent.service-license.replace',
        'agent.service-license.revoke',
        'agent.service-license.use'
      ].includes(request.action) ||
      !request.resource.id ||
      !/^sha256:[a-f0-9]{64}$/.test(request.context?.argumentsDigest ?? '')
    )
      return deny('invalid_license_command');
    const principal = request.principal;
    const using = request.action === 'agent.service-license.use';
    if (
      principal.kind !== 'account' &&
      principal.kind !== 'local-owner' &&
      !(using && principal.kind === 'service')
    )
      return deny('human_license_authority_required');
    if (!(await this.ownership.active(principal))) return deny('license_identity_inactive');
    const revoke = request.action === 'agent.service-license.revoke';
    const replacing = request.action === 'agent.service-license.replace';
    const issuance = request.context?.licenseIssuance
      ? serviceLicenseIssuanceSchema.safeParse(request.context.licenseIssuance)
      : null;
    if (issuance && (!issuance.success || using || revoke))
      return deny('invalid_license_delegation');
    const license =
      revoke || using || replacing
        ? await this.store.getServiceLicense(request.resource.scope.tenantId, request.resource.id)
        : null;
    if ((revoke || using || replacing) && !license) return deny('license_not_found');
    if (
      replacing &&
      authorizationSnapshotDigest(license!.parent ?? null) !==
        authorizationSnapshotDigest(issuance?.success ? issuance.data.parent : null)
    )
      return deny('license_parent_changed');
    const replacement = replacing
      ? serviceLicenseReplacementSchema.safeParse(request.context?.licenseReplacement)
      : null;
    if (
      replacing &&
      (!replacement?.success || replacement.data.expectedDigest !== license!.contentDigest)
    )
      return deny('invalid_license_replacement');
    const use = using ? serviceLicenseUseSchema.safeParse(request.context?.licenseUse) : null;
    if (
      using &&
      (!use?.success || authorizationSnapshotDigest(use.data) !== request.context?.argumentsDigest)
    )
      return deny('invalid_license_use');
    const candidate = await this.store.getCandidate(
      request.resource.scope.tenantId,
      replacement?.success
        ? replacement.data.candidateId
        : use?.success
          ? use.data.candidateId
          : issuance?.success
            ? issuance.data.candidateId
            : (license?.candidateId ?? request.resource.id)
    );
    if (!candidate) return deny('candidate_not_found');
    if (
      replacing &&
      (!replacement?.success ||
        candidate.candidateDigest !== replacement.data.candidateDigest ||
        candidate.agentId !== license!.agentId)
    )
      return deny('invalid_license_replacement');
    const agent = await this.store.getAgent(candidate.tenantId, candidate.agentId);
    const creation = await this.store.getCreationEvidence(candidate.tenantId, candidate.agentId);
    if (
      !agent ||
      !creation ||
      creation.authority !== this.authority ||
      creation.scope.tenantId !== request.resource.scope.tenantId ||
      creation.scope.userId !== request.resource.scope.userId ||
      (!using &&
        !issuance &&
        !(revoke && license?.parent) &&
        (principal.scope.tenantId !== creation.scope.tenantId ||
          principal.scope.userId !== creation.scope.userId))
    )
      return deny('source_ownership_unproven');
    denyBasis = [agentCreationBasis(creation)];
    if (license)
      denyBasis.push({
        authority: this.authority,
        domain: 'agent',
        scope: license.scope,
        id: license.id,
        revision: '1',
        contentDigest: license.contentDigest
      });
    const owner = await this.ownership.owner(creation, agent);
    const principalId =
      principal.kind === 'account'
        ? principal.accountId
        : principal.kind === 'local-owner'
          ? principal.ownerId
          : principal.serviceAccountId;
    const isOwner =
      owner?.kind === principal.kind &&
      owner.id === principalId &&
      principal.scope.tenantId === creation.scope.tenantId &&
      principal.scope.userId === creation.scope.userId;
    const isIssuer =
      license?.issuer.kind === principal.kind &&
      license.issuer.id === principalId &&
      principal.scope.tenantId === (license.issuerScope ?? license.scope).tenantId &&
      principal.scope.userId === (license.issuerScope ?? license.scope).userId &&
      (principal.kind !== 'local-owner' || principal.deviceId === license.issuerDeviceId);
    const basis: AuthorizationBasisRef[] = [agentCreationBasis(creation)];
    let delegatedChain: AgentServiceLicense | null = null;
    let ancestorExpiry = Infinity;
    // Editors and administrators cannot replace the resource's root or a bounded parent.
    if (
      !owner ||
      creation.creator.kind !== owner.kind ||
      creation.creator.id !== owner.id ||
      (!using &&
        !issuance &&
        !(revoke && license?.parent && isIssuer) &&
        (!isOwner || !(await this.ownership.authorize(principal, agent))))
    )
      return deny('license_issuer_not_authorized');
    if (issuance?.success) {
      const proposal = issuance.data;
      const expectedCommand = authorizationSnapshotDigest({
        tenantId: candidate.tenantId,
        candidateId: candidate.id,
        candidateDigest: candidate.candidateDigest,
        terms: proposal.terms,
        idempotencyKey: proposal.idempotencyKey,
        issuer: licensePrincipalSubject(principal),
        issuerScope: principal.scope,
        parent: proposal.parent,
        ...(replacing
          ? { supersedes: { id: license!.id, contentDigest: license!.contentDigest } }
          : {})
      });
      if (
        proposal.candidateId !== candidate.id ||
        proposal.candidateDigest !== candidate.candidateDigest ||
        request.context?.argumentsDigest !== expectedCommand ||
        (replacing && !isIssuer) ||
        (!replacing && request.resource.id !== candidate.id)
      )
        return deny('invalid_license_delegation');
      const parent = await this.store.getServiceLicense(candidate.tenantId, proposal.parent.id);
      if (!parent) return deny('license_parent_missing');
      denyBasis.push(serviceLicenseBasis(parent));
      try {
        assertServiceLicenseDelegation(parent, {
          agentId: agent.id,
          authority: creation.authority,
          scope: creation.scope,
          issuer: licensePrincipalSubject(principal),
          candidateId: candidate.id,
          candidateDigest: candidate.candidateDigest,
          creationId: creation.id,
          creationDigest: creation.contentDigest,
          terms: proposal.terms,
          parent: proposal.parent
        });
      } catch {
        return deny('license_delegation_exceeds_parent');
      }
      delegatedChain = parent;
    } else if (using && license?.parent) delegatedChain = license;
    if (delegatedChain) {
      try {
        const chain = await readServiceLicenseChain(this.store, delegatedChain, this.now());
        denyBasis.push(...chain.basis);
        const root = chain.licenses.at(-1)!;
        if (
          root.issuer.kind !== owner.kind ||
          root.issuer.id !== owner.id ||
          root.creationId !== creation.id ||
          root.creationDigest !== creation.contentDigest ||
          root.authority !== this.authority
        )
          return deny('license_ownership_changed');
        for (const ancestor of chain.licenses) {
          if (!(await this.ownership.activeIssuer?.(ancestor)))
            return deny('license_issuer_inactive');
          ancestorExpiry = Math.min(
            ancestorExpiry,
            ancestor.terms.expiresAt ? Date.parse(ancestor.terms.expiresAt) : Infinity
          );
        }
        basis.push(...chain.basis);
      } catch {
        return deny('license_ancestor_invalid');
      }
    }
    if (
      using &&
      (!license ||
        !use?.success ||
        (!license.parent &&
          (owner.kind !== license.issuer.kind || owner.id !== license.issuer.id)) ||
        license.creationId !== creation.id ||
        license.creationDigest !== creation.contentDigest ||
        license.authority !== this.authority ||
        !serviceLicenseCovers(license, {
          principal,
          agentId: candidate.agentId,
          ...use.data,
          now: this.now()
        }) ||
        candidate.candidateDigest !== use.data.candidateDigest ||
        (await this.store.getServiceLicenseRevocation(license.scope.tenantId, license.id)))
    )
      return deny('license_not_applicable');
    if ((using || replacing) && license?.supersedes) {
      const predecessor = await this.store.getServiceLicense(
        license.scope.tenantId,
        license.supersedes.id
      );
      const receipt = await this.store.getServiceLicenseRevocation(
        license.scope.tenantId,
        license.supersedes.id
      );
      if (!predecessor || !receipt) return deny('license_replacement_receipt_missing');
      try {
        assertServiceLicenseReplacement(predecessor, license, receipt);
      } catch {
        return deny('license_replacement_receipt_invalid');
      }
      const receiptBasis: AuthorizationBasisRef = {
        authority: this.authority,
        domain: 'agent',
        scope: receipt.scope,
        id: receipt.id,
        revision: '1',
        contentDigest: receipt.contentDigest
      };
      basis.push(receiptBasis);
      denyBasis.push(receiptBasis);
    }
    if (replacing) {
      if (
        license!.creationId !== creation.id ||
        license!.creationDigest !== creation.contentDigest ||
        (!license!.parent &&
          (license!.issuer.kind !== owner.kind || license!.issuer.id !== owner.id)) ||
        license!.authority !== this.authority
      )
        return deny('license_ownership_changed');
      // Authorization covers the attempted command; the domain transaction enforces the
      // live predecessor CAS and permits only an exact committed retry after revocation.
      basis.push(denyBasis[1]!);
    }
    if (revoke) {
      if (license!.creationId !== creation.id || license!.creationDigest !== creation.contentDigest)
        return deny('license_ownership_changed');
      basis.push({
        authority: this.authority,
        domain: 'agent',
        scope: license!.scope,
        id: license!.id,
        revision: '1',
        contentDigest: license!.contentDigest
      });
    } else {
      const chain = await readCandidateSourceChain(this.store, candidate.tenantId, candidate.id);
      if (
        !chain.creation ||
        chain.creation.contentDigest !== creation.contentDigest ||
        chain.evidence?.source?.history !== 'recorded' ||
        chain.evidence.source.constructions.length ||
        chain.evidence.source.derivations?.length
      )
        return deny('upstream_license_evidence_required');
      if (
        chain.evidence.workflowBindings.length ||
        candidate.canonicalSpec.dependencyRequirements.some(
          (d) => d.id !== NATIVE_ARTIFACT_DEPENDENCY
        )
      )
        return deny('dependency_license_evidence_required');
      const artifact = await this.store.getCandidateArtifactRevision(
        candidate.tenantId,
        candidate.id
      );
      if (!artifact) return deny('native_artifact_required');
      verifyNativeCandidate(candidate, artifact, true);
      const decisions = await this.store.listDecisionsForCandidate(
        candidate.tenantId,
        candidate.id
      );
      const approved = decisions.find(
        (d) => d.outcome === 'approved' && decisionLive(decisions, d.id, candidate)
      );
      if (!approved) return deny('live_admission_required');
      await verifyAdmissionProof(this.store, candidate, approved);
      basis.push({
        authority: this.authority,
        domain: 'agent',
        scope: creation.scope,
        id: approved.id,
        revision: approved.policyRevision,
        contentDigest: approved.decisionDigest
      });
      basis.push({
        authority: this.authority,
        domain: 'source',
        scope: creation.scope,
        id: candidate.id,
        revision: candidate.candidateDigest,
        contentDigest: chain.evidence.contentDigest
      });
    }
    if (using) {
      if (await this.store.getServiceLicenseRevocation(license!.scope.tenantId, license!.id))
        return deny('license_revoked');
      basis.push({
        authority: this.authority,
        domain: 'agent',
        scope: license!.scope,
        id: license!.id,
        revision: '1',
        contentDigest: license!.contentDigest
      });
    }
    if (delegatedChain) {
      try {
        const current = await readServiceLicenseChain(this.store, delegatedChain, this.now());
        for (const ancestor of current.licenses)
          if (!(await this.ownership.activeIssuer?.(ancestor)))
            return deny('license_issuer_inactive');
      } catch {
        return deny('license_ancestor_invalid');
      }
      if (!(await this.ownership.active(principal))) return deny('license_identity_inactive');
    }
    return {
      effect: 'allow',
      decisionId: newEntityId(),
      policyVersion: policy,
      expiresAt: new Date(
        Math.min(
          this.now().getTime() + 30_000,
          ancestorExpiry,
          using && license?.terms.expiresAt ? Date.parse(license.terms.expiresAt) : Infinity
        )
      ).toISOString(),
      obligations: [{ kind: 'audit' }],
      evidence: {
        schemaVersion: 1,
        basis,
        confirmedScopeDigest: authorizationRequestDigest(request),
        policyVersion: policy
      }
    };
  }
}

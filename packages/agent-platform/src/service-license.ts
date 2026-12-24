import { z } from 'zod';
import { isEntityId, newEntityId } from '@keeco/ids';
import {
  authorizationEvidenceSchema,
  type Principal,
  type AuthorizationRequest
} from '@keeco/contracts';
import {
  authorizationRequestDigest,
  authorizationSnapshotDigest,
  type AuthorizationPortService,
  type AuthorizationAuditStore
} from '@keeco/identity';
import type { AgentPlatformStore } from './store.js';
import { AgentPlatformError } from './types.js';
import type { AuthorizationAuditEntry } from '@keeco/identity';
import type { AgentCreationEvidence } from './creation-evidence.js';
import type { AgentCandidateRecord } from './lifecycle.js';

const entity = z.string().refine(isEntityId);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const subject = z.strictObject({ kind: z.enum(['account', 'local-owner', 'service']), id: entity });
const licenseReference = z.strictObject({ id: entity, contentDigest: digest });
const scopeSchema = z.strictObject({ tenantId: z.string().min(1), userId: z.string().min(1) });
export const serviceLicenseReplacementSchema = z.strictObject({
  expectedDigest: digest,
  candidateId: entity,
  candidateDigest: digest
});
export const serviceLicenseUseSchema = z.strictObject({
  candidateId: entity,
  candidateDigest: digest,
  form: z.enum(['browser', 'a2a', 'acp']),
  hostId: entity
});
export const agentServiceLicenseTermsSchema = z
  .strictObject({
    versions: z.enum(['pinned', 'all-versions']),
    beneficiaries: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('authenticated') }),
      z.strictObject({ kind: z.literal('subjects'), subjects: z.array(subject).min(1).max(128) })
    ]),
    forms: z
      .array(z.enum(['browser', 'a2a', 'acp']))
      .min(1)
      .max(3),
    hosts: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('any') }),
      z.strictObject({ kind: z.literal('specified'), ids: z.array(entity).min(1).max(128) })
    ]),
    validFrom: z.iso.datetime(),
    expiresAt: z.iso.datetime().nullable(),
    delegation: z.strictObject({ allowed: z.boolean(), maxDepth: z.number().int().min(0).max(32) })
  })
  .superRefine((terms, ctx) => {
    if (
      (terms.expiresAt !== null && Date.parse(terms.expiresAt) <= Date.parse(terms.validFrom)) ||
      terms.delegation.allowed !== terms.delegation.maxDepth > 0 ||
      new Set(terms.forms).size !== terms.forms.length ||
      (terms.hosts.kind === 'specified' &&
        new Set(terms.hosts.ids).size !== terms.hosts.ids.length) ||
      (terms.beneficiaries.kind === 'subjects' &&
        new Set(terms.beneficiaries.subjects.map((s) => `${s.kind}:${s.id}`)).size !==
          terms.beneficiaries.subjects.length)
    )
      ctx.addIssue({ code: 'custom', message: 'Inconsistent service license conditions' });
  });
export type AgentServiceLicenseTerms = z.infer<typeof agentServiceLicenseTermsSchema>;
export const serviceLicenseIssuanceSchema = z.strictObject({
  candidateId: entity,
  candidateDigest: digest,
  terms: agentServiceLicenseTermsSchema,
  idempotencyKey: z.string().min(1).max(256),
  parent: licenseReference
});
const licenseSnapshot = z.strictObject({
  schemaVersion: z.literal(1),
  id: entity,
  agentId: entity,
  scope: scopeSchema,
  authority: z.enum(['device', 'account']),
  issuer: subject,
  issuerDeviceId: entity.nullable(),
  issuerScope: scopeSchema.optional(),
  parent: licenseReference.optional(),
  candidateId: entity,
  candidateDigest: digest,
  creationId: entity,
  creationDigest: digest,
  terms: agentServiceLicenseTermsSchema,
  supersedes: licenseReference.optional(),
  idempotencyKey: z.string().min(1).max(256),
  commandDigest: digest,
  decisionId: entity,
  evidence: authorizationEvidenceSchema,
  createdAt: z.iso.datetime()
});
export const agentServiceLicenseSchema = licenseSnapshot.extend({ contentDigest: digest });
export type AgentServiceLicense = z.infer<typeof agentServiceLicenseSchema>;
const revocationSnapshot = z.strictObject({
  schemaVersion: z.literal(1),
  id: entity,
  licenseId: entity,
  licenseDigest: digest,
  scope: z.strictObject({ tenantId: z.string().min(1), userId: z.string().min(1) }),
  actor: subject,
  actorDeviceId: entity.nullable(),
  actorScope: scopeSchema.optional(),
  replacement: licenseReference
    .extend({
      candidateId: entity,
      candidateDigest: digest,
      commandDigest: digest,
      issuance: serviceLicenseIssuanceSchema.optional()
    })
    .optional(),
  decisionId: entity,
  evidence: authorizationEvidenceSchema,
  revokedAt: z.iso.datetime()
});
export const agentServiceLicenseRevocationSchema = revocationSnapshot.extend({
  contentDigest: digest
});
export type AgentServiceLicenseRevocation = z.infer<typeof agentServiceLicenseRevocationSchema>;
function commandOf(record: AgentServiceLicense) {
  return {
    tenantId: record.scope.tenantId,
    candidateId: record.candidateId,
    candidateDigest: record.candidateDigest,
    terms: record.terms,
    idempotencyKey: record.idempotencyKey,
    issuer: record.issuer,
    ...(record.parent ? { parent: record.parent, issuerScope: record.issuerScope } : {}),
    ...(record.supersedes ? { supersedes: record.supersedes } : {})
  };
}
function licenseAuditRequest(
  record: AgentServiceLicense | AgentServiceLicenseRevocation
): AuthorizationRequest {
  const issuing = 'candidateId' in record,
    actor = issuing ? record.issuer : record.actor;
  const deviceId = issuing ? record.issuerDeviceId : record.actorDeviceId;
  const actorScope = (issuing ? record.issuerScope : record.actorScope) ?? record.scope;
  const replacement = issuing
    ? record.supersedes && {
        expectedDigest: record.supersedes.contentDigest,
        candidateId: record.candidateId,
        candidateDigest: record.candidateDigest,
        commandDigest: record.commandDigest
      }
    : record.replacement && {
        expectedDigest: record.licenseDigest,
        candidateId: record.replacement.candidateId,
        candidateDigest: record.replacement.candidateDigest,
        commandDigest: record.replacement.commandDigest
      };
  if (actor.kind === 'service' || (actor.kind === 'local-owner') !== (deviceId !== null))
    throw new AgentPlatformError('agent_service_license_invalid', 'Invalid license actor proof');
  const principal: Principal =
    actor.kind === 'account'
      ? {
          kind: 'account',
          accountId: actor.id,
          scope: actorScope,
          proof: { kind: 'session', sessionId: '' }
        }
      : {
          kind: 'local-owner',
          ownerId: actor.id,
          deviceId: deviceId!,
          scope: actorScope,
          proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: '' }
        };
  // Authentication secrets are deliberately absent from the original request digest.
  return {
    principal,
    action: replacement
      ? 'agent.service-license.replace'
      : issuing
        ? 'agent.service-license.issue'
        : 'agent.service-license.revoke',
    resource: {
      type: AGENT_SERVICE_LICENSE_RESOURCE,
      id: replacement
        ? issuing
          ? record.supersedes!.id
          : record.licenseId
        : issuing
          ? record.candidateId
          : record.licenseId,
      scope: record.scope
    },
    context: {
      ...(issuing && record.parent
        ? {
            licenseIssuance: {
              candidateId: record.candidateId,
              candidateDigest: record.candidateDigest,
              terms: record.terms,
              idempotencyKey: record.idempotencyKey,
              parent: record.parent
            }
          }
        : !issuing && record.replacement?.issuance
          ? { licenseIssuance: record.replacement.issuance }
          : {}),
      ...(replacement
        ? {
            licenseReplacement: {
              expectedDigest: replacement.expectedDigest,
              candidateId: replacement.candidateId,
              candidateDigest: replacement.candidateDigest
            }
          }
        : {}),
      argumentsDigest: replacement
        ? replacement.commandDigest
        : issuing
          ? record.commandDigest
          : authorizationSnapshotDigest({
              licenseId: record.licenseId,
              contentDigest: record.licenseDigest
            })
    }
  };
}
export function assertServiceLicenseBinding(
  license: AgentServiceLicense,
  candidate: AgentCandidateRecord | null,
  creation: AgentCreationEvidence | null
) {
  validateServiceLicense(license);
  if (
    !candidate ||
    !creation ||
    candidate.tenantId !== license.scope.tenantId ||
    candidate.id !== license.candidateId ||
    candidate.agentId !== license.agentId ||
    candidate.candidateDigest !== license.candidateDigest ||
    candidate.sourceEvidence?.source?.creation?.id !== creation.id ||
    candidate.sourceEvidence?.source?.creation?.contentDigest !== creation.contentDigest ||
    creation.id !== license.creationId ||
    creation.contentDigest !== license.creationDigest ||
    creation.scope.tenantId !== license.scope.tenantId ||
    creation.scope.userId !== license.scope.userId ||
    creation.authority !== license.authority ||
    (!license.parent &&
      (creation.creator.kind !== license.issuer.kind || creation.creator.id !== license.issuer.id))
  )
    throw new AgentPlatformError(
      'agent_service_license_invalid',
      'License source binding is inconsistent'
    );
}
export function assertServiceLicenseAudit(
  record: AgentServiceLicense | AgentServiceLicenseRevocation,
  audit: AuthorizationAuditEntry | null
) {
  const issuing = 'candidateId' in record;
  const actor = issuing ? record.issuer : record.actor;
  const request = licenseAuditRequest(record);
  if (
    !audit ||
    audit.decisionId !== record.decisionId ||
    audit.effect !== 'allow' ||
    audit.action !== request.action ||
    audit.resourceType !== AGENT_SERVICE_LICENSE_RESOURCE ||
    audit.resourceId !== request.resource.id ||
    audit.scopeTenantId !== record.scope.tenantId ||
    audit.scopeUserId !== record.scope.userId ||
    audit.principalKind !== actor.kind ||
    audit.principalId !== actor.id ||
    !audit.evidence ||
    !audit.expiresAt ||
    !Number.isFinite(Date.parse(audit.expiresAt)) ||
    Date.parse(audit.expiresAt) <= Date.now() ||
    audit.obligations.some((o) => o.kind !== 'audit') ||
    audit.evidence.confirmedScopeDigest !==
      authorizationRequestDigest(licenseAuditRequest(record)) ||
    authorizationSnapshotDigest(audit.evidence) !== authorizationSnapshotDigest(record.evidence)
  )
    throw new AgentPlatformError(
      'agent_service_license_forbidden',
      'Matching durable license authorization is required'
    );
}
export function validateServiceLicense(value: unknown): AgentServiceLicense {
  const parsed = agentServiceLicenseSchema.parse(value);
  const { contentDigest, ...snapshot } = parsed;
  if (
    Boolean(parsed.parent) !== Boolean(parsed.issuerScope) ||
    authorizationSnapshotDigest(snapshot) !== contentDigest ||
    authorizationSnapshotDigest(commandOf(parsed)) !== parsed.commandDigest ||
    parsed.evidence.confirmedScopeDigest !== authorizationRequestDigest(licenseAuditRequest(parsed))
  )
    throw new AgentPlatformError(
      'agent_service_license_invalid',
      'License evidence is inconsistent'
    );
  return parsed;
}
export function validateServiceLicenseRevocation(value: unknown): AgentServiceLicenseRevocation {
  const parsed = agentServiceLicenseRevocationSchema.parse(value);
  const { contentDigest, ...snapshot } = parsed;
  if (
    authorizationSnapshotDigest(snapshot) !== contentDigest ||
    parsed.evidence.confirmedScopeDigest !== authorizationRequestDigest(licenseAuditRequest(parsed))
  )
    throw new AgentPlatformError(
      'agent_service_license_invalid',
      'License revocation is inconsistent'
    );
  return parsed;
}
export const AGENT_SERVICE_LICENSE_RESOURCE = 'agent.service-license';
/** The two immutable domain records are the committed replacement receipt. */
export function assertServiceLicenseReplacement(
  old: AgentServiceLicense | null,
  next: AgentServiceLicense,
  revocation: AgentServiceLicenseRevocation | null
) {
  validateServiceLicense(next);
  if (old) validateServiceLicense(old);
  if (revocation) validateServiceLicenseRevocation(revocation);
  if (
    !old ||
    !revocation ||
    !next.supersedes ||
    !revocation.replacement ||
    next.id === old.id ||
    next.supersedes.id !== old.id ||
    next.supersedes.contentDigest !== old.contentDigest ||
    next.agentId !== old.agentId ||
    next.creationId !== old.creationId ||
    next.creationDigest !== old.creationDigest ||
    next.authority !== old.authority ||
    next.scope.tenantId !== old.scope.tenantId ||
    next.scope.userId !== old.scope.userId ||
    next.issuer.kind !== old.issuer.kind ||
    next.issuer.id !== old.issuer.id ||
    authorizationSnapshotDigest(next.parent ?? null) !==
      authorizationSnapshotDigest(old.parent ?? null) ||
    authorizationSnapshotDigest(next.issuerScope ?? next.scope) !==
      authorizationSnapshotDigest(old.issuerScope ?? old.scope) ||
    revocation.licenseId !== old.id ||
    revocation.licenseDigest !== old.contentDigest ||
    revocation.scope.tenantId !== old.scope.tenantId ||
    revocation.scope.userId !== old.scope.userId ||
    revocation.actor.kind !== next.issuer.kind ||
    revocation.actor.id !== next.issuer.id ||
    revocation.actorDeviceId !== next.issuerDeviceId ||
    authorizationSnapshotDigest(revocation.actorScope ?? revocation.scope) !==
      authorizationSnapshotDigest(next.issuerScope ?? next.scope) ||
    revocation.replacement.id !== next.id ||
    revocation.replacement.contentDigest !== next.contentDigest ||
    revocation.replacement.candidateId !== next.candidateId ||
    revocation.replacement.candidateDigest !== next.candidateDigest ||
    revocation.replacement.commandDigest !== next.commandDigest ||
    authorizationSnapshotDigest(revocation.replacement.issuance ?? null) !==
      authorizationSnapshotDigest(
        next.parent
          ? {
              candidateId: next.candidateId,
              candidateDigest: next.candidateDigest,
              terms: next.terms,
              idempotencyKey: next.idempotencyKey,
              parent: next.parent
            }
          : null
      ) ||
    revocation.decisionId !== next.decisionId ||
    authorizationSnapshotDigest(revocation.evidence) !== authorizationSnapshotDigest(next.evidence)
  )
    throw new AgentPlatformError(
      'agent_service_license_invalid',
      'Replacement receipt does not bind both licenses'
    );
}
export function licensePrincipalSubject(principal: Principal) {
  if (principal.kind === 'account')
    return subject.parse({ kind: principal.kind, id: principal.accountId });
  if (principal.kind === 'local-owner')
    return subject.parse({ kind: principal.kind, id: principal.ownerId });
  if (principal.kind === 'service')
    return subject.parse({ kind: principal.kind, id: principal.serviceAccountId });
  throw new AgentPlatformError(
    'agent_service_license_forbidden',
    'An explicit accountable subject is required'
  );
}

/** Conditions only, never proof of source rights, resource access, or current identity. */
export function serviceLicenseCovers(
  license: AgentServiceLicense,
  input: {
    principal: Principal;
    agentId: string;
    candidateId: string;
    candidateDigest: string;
    form: AgentServiceLicenseTerms['forms'][number];
    hostId: string;
    now: Date;
  }
): boolean {
  validateServiceLicense(license);
  const receiver = licensePrincipalSubject(input.principal);
  const terms = license.terms;
  return (
    input.agentId === license.agentId &&
    Number.isFinite(input.now.getTime()) &&
    Date.parse(terms.validFrom) <= input.now.getTime() &&
    (terms.expiresAt === null || input.now.getTime() < Date.parse(terms.expiresAt)) &&
    (terms.versions === 'all-versions' ||
      (input.candidateId === license.candidateId &&
        input.candidateDigest === license.candidateDigest)) &&
    terms.forms.includes(input.form) &&
    (terms.hosts.kind === 'any' || terms.hosts.ids.includes(input.hostId)) &&
    (terms.beneficiaries.kind === 'authenticated' ||
      terms.beneficiaries.subjects.some((s) => s.kind === receiver.kind && s.id === receiver.id))
  );
}

/** Writes only the original Agent domain. The original authorization port owns every decision. */
export class AgentServiceLicenseService {
  constructor(
    private readonly store: AgentPlatformStore,
    private readonly authorization: Pick<AuthorizationPortService, 'authorize'>,
    private readonly audit: Pick<AuthorizationAuditStore, 'readDecision'>,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Qualification only: an allow grants neither execution nor resource/budget access. */
  async authorizeUse(
    principal: Principal,
    tenantId: string,
    licenseId: string,
    input: z.infer<typeof serviceLicenseUseSchema>
  ) {
    principal = structuredClone(principal);
    const licenseUse = serviceLicenseUseSchema.parse(input);
    const license = await this.store.getServiceLicense(tenantId, licenseId);
    if (!license)
      throw new AgentPlatformError('agent_service_license_invalid', 'License not found');
    return this.authorization.authorize({
      principal,
      action: 'agent.service-license.use',
      resource: { type: AGENT_SERVICE_LICENSE_RESOURCE, id: licenseId, scope: license.scope },
      context: { licenseUse, argumentsDigest: authorizationSnapshotDigest(licenseUse) }
    });
  }

  private async approved(request: AuthorizationRequest) {
    const decision = await this.authorization.authorize(request);
    if (
      decision.effect !== 'allow' ||
      !decision.evidence ||
      decision.evidence.confirmedScopeDigest !== authorizationRequestDigest(request) ||
      (decision.expiresAt !== null &&
        (!Number.isFinite(Date.parse(decision.expiresAt)) ||
          Date.parse(decision.expiresAt) <= this.now().getTime())) ||
      decision.obligations.some((o) => o.kind !== 'audit')
    )
      throw new AgentPlatformError(
        'agent_service_license_forbidden',
        'Service license authorization is unavailable or denied'
      );
    const recorded = await this.audit.readDecision(request.resource.scope, decision.decisionId);
    if (
      !recorded ||
      !recorded.evidence ||
      recorded.effect !== 'allow' ||
      recorded.action !== request.action ||
      recorded.resourceId !== request.resource.id ||
      recorded.resourceType !== request.resource.type ||
      authorizationSnapshotDigest(recorded.evidence) !==
        authorizationSnapshotDigest(decision.evidence)
    )
      throw new AgentPlatformError(
        'agent_service_license_forbidden',
        'A durable matching authorization decision is required'
      );
    return decision;
  }

  async issue(
    principal: Principal,
    input: {
      tenantId: string;
      candidateId: string;
      candidateDigest: string;
      terms: AgentServiceLicenseTerms;
      idempotencyKey: string;
      supersedes?: { id: string; contentDigest: string };
      parent?: { id: string; contentDigest: string };
    }
  ): Promise<AgentServiceLicense> {
    principal = structuredClone(principal);
    input = structuredClone(input);
    if (principal.kind !== 'account' && principal.kind !== 'local-owner')
      throw new AgentPlatformError(
        'agent_service_license_forbidden',
        'Long-lived licenses require a human management action'
      );
    const issuer = licensePrincipalSubject(principal);
    const terms = agentServiceLicenseTermsSchema.parse(input.terms);
    const supersedes = input.supersedes ? licenseReference.parse(input.supersedes) : undefined;
    const parent = input.parent ? licenseReference.parse(input.parent) : undefined;
    const candidate = await this.store.getCandidate(input.tenantId, input.candidateId);
    if (!candidate || candidate.candidateDigest !== input.candidateDigest)
      throw new AgentPlatformError('agent_service_license_invalid', 'Exact candidate is required');
    const creation = await this.store.getCreationEvidence(input.tenantId, candidate.agentId);
    if (!creation)
      throw new AgentPlatformError(
        'agent_service_license_forbidden',
        'Source ownership is missing'
      );
    const old = supersedes
      ? await this.store.getServiceLicense(input.tenantId, supersedes.id)
      : null;
    if (
      supersedes &&
      (!old ||
        old.contentDigest !== supersedes.contentDigest ||
        old.agentId !== candidate.agentId ||
        old.creationId !== creation.id ||
        old.creationDigest !== creation.contentDigest)
    )
      throw new AgentPlatformError(
        'agent_service_license_invalid',
        'Exact replacement source is required'
      );
    const commandDigest = authorizationSnapshotDigest({
      tenantId: input.tenantId,
      candidateId: input.candidateId,
      candidateDigest: input.candidateDigest,
      terms,
      idempotencyKey: input.idempotencyKey,
      issuer,
      ...(parent ? { parent, issuerScope: principal.scope } : {}),
      ...(supersedes ? { supersedes } : {})
    });
    const request: AuthorizationRequest = {
      principal,
      action: supersedes ? 'agent.service-license.replace' : 'agent.service-license.issue',
      resource: {
        type: AGENT_SERVICE_LICENSE_RESOURCE,
        id: supersedes?.id ?? candidate.id,
        scope: creation.scope
      },
      context: {
        argumentsDigest: commandDigest,
        ...(parent
          ? {
              licenseIssuance: {
                candidateId: candidate.id,
                candidateDigest: candidate.candidateDigest,
                terms,
                idempotencyKey: input.idempotencyKey,
                parent
              }
            }
          : {}),
        ...(supersedes
          ? {
              licenseReplacement: {
                expectedDigest: supersedes.contentDigest,
                candidateId: candidate.id,
                candidateDigest: candidate.candidateDigest
              }
            }
          : {})
      }
    };
    const decision = await this.approved(request);
    const existing = await this.store.findServiceLicenseByKey(input.tenantId, input.idempotencyKey);
    if (existing) {
      if (existing.commandDigest !== commandDigest)
        throw new AgentPlatformError(
          'agent_service_license_conflict',
          'License idempotency conflict'
        );
      if (supersedes)
        assertServiceLicenseReplacement(
          old,
          existing,
          await this.store.getServiceLicenseRevocation(input.tenantId, supersedes.id)
        );
      return existing;
    }
    const snapshot = licenseSnapshot.parse({
      schemaVersion: 1,
      id: newEntityId(),
      agentId: candidate.agentId,
      scope: creation.scope,
      authority: creation.authority,
      issuer,
      issuerDeviceId: principal.kind === 'local-owner' ? principal.deviceId : null,
      ...(parent ? { parent, issuerScope: principal.scope } : {}),
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      creationId: creation.id,
      creationDigest: creation.contentDigest,
      terms,
      ...(supersedes ? { supersedes } : {}),
      idempotencyKey: input.idempotencyKey,
      commandDigest,
      decisionId: decision.decisionId,
      evidence: decision.evidence,
      createdAt: this.now().toISOString()
    });
    const license: AgentServiceLicense = {
      ...snapshot,
      contentDigest: authorizationSnapshotDigest(snapshot)
    };
    if (!supersedes) return this.store.insertServiceLicense(license);
    const revocation = revocationSnapshot.parse({
      schemaVersion: 1,
      id: newEntityId(),
      licenseId: supersedes.id,
      licenseDigest: supersedes.contentDigest,
      scope: creation.scope,
      actor: issuer,
      actorDeviceId: license.issuerDeviceId,
      ...(parent ? { actorScope: principal.scope } : {}),
      decisionId: decision.decisionId,
      evidence: decision.evidence,
      revokedAt: this.now().toISOString(),
      replacement: {
        id: license.id,
        contentDigest: license.contentDigest,
        candidateId: license.candidateId,
        candidateDigest: license.candidateDigest,
        commandDigest,
        ...(parent
          ? {
              issuance: {
                candidateId: license.candidateId,
                candidateDigest: license.candidateDigest,
                terms: license.terms,
                idempotencyKey: license.idempotencyKey,
                parent
              }
            }
          : {})
      }
    });
    return this.store.replaceServiceLicense(license, {
      ...revocation,
      contentDigest: authorizationSnapshotDigest(revocation)
    });
  }

  async revoke(
    principal: Principal,
    tenantId: string,
    licenseId: string
  ): Promise<AgentServiceLicenseRevocation> {
    principal = structuredClone(principal);
    if (principal.kind !== 'account' && principal.kind !== 'local-owner')
      throw new AgentPlatformError(
        'agent_service_license_forbidden',
        'License revocation requires a human management action'
      );
    const license = await this.store.getServiceLicense(tenantId, licenseId);
    if (!license)
      throw new AgentPlatformError('agent_service_license_invalid', 'License not found');
    const request: AuthorizationRequest = {
      principal,
      action: 'agent.service-license.revoke',
      resource: { type: AGENT_SERVICE_LICENSE_RESOURCE, id: license.id, scope: license.scope },
      context: {
        argumentsDigest: authorizationSnapshotDigest({
          licenseId,
          contentDigest: license.contentDigest
        })
      }
    };
    const decision = await this.approved(request);
    const previous = await this.store.getServiceLicenseRevocation(tenantId, licenseId);
    if (previous) return previous;
    const snapshot = revocationSnapshot.parse({
      schemaVersion: 1,
      id: newEntityId(),
      licenseId,
      licenseDigest: license.contentDigest,
      scope: license.scope,
      actor: licensePrincipalSubject(principal),
      actorDeviceId: principal.kind === 'local-owner' ? principal.deviceId : null,
      ...(license.parent ? { actorScope: principal.scope } : {}),
      decisionId: decision.decisionId,
      evidence: decision.evidence,
      revokedAt: this.now().toISOString()
    });
    return this.store.insertServiceLicenseRevocation({
      ...snapshot,
      contentDigest: authorizationSnapshotDigest(snapshot)
    });
  }
}

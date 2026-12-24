import type { AuthorizationBasisRef } from '@keeco/contracts';
import {
  assertServiceLicenseReplacement,
  validateServiceLicense,
  type AgentServiceLicense,
  type AgentServiceLicenseTerms
} from './service-license.js';
import type { AgentPlatformStore } from './store.js';
import { AgentPlatformError } from './types.js';

type Child = Pick<
  AgentServiceLicense,
  | 'agentId'
  | 'authority'
  | 'scope'
  | 'issuer'
  | 'candidateId'
  | 'candidateDigest'
  | 'creationId'
  | 'creationDigest'
  | 'terms'
  | 'parent'
>;
type Reader = Pick<AgentPlatformStore, 'getServiceLicense' | 'getServiceLicenseRevocation'>;

function refused(message: string): never {
  throw new AgentPlatformError('agent_service_license_forbidden', message);
}
export function serviceLicenseBeneficiary(
  terms: AgentServiceLicenseTerms,
  subject: AgentServiceLicense['issuer']
): boolean {
  return (
    terms.beneficiaries.kind === 'authenticated' ||
    terms.beneficiaries.subjects.some((s) => s.kind === subject.kind && s.id === subject.id)
  );
}

/** Conditions are intersected, never merged. A recipient set is also the onward-grant ceiling. */
export function assertServiceLicenseDelegation(parent: AgentServiceLicense, child: Child): void {
  validateServiceLicense(parent);
  const p = parent.terms,
    c = child.terms;
  if (
    !child.parent ||
    child.parent.id !== parent.id ||
    child.parent.contentDigest !== parent.contentDigest ||
    child.agentId !== parent.agentId ||
    child.authority !== parent.authority ||
    child.scope.tenantId !== parent.scope.tenantId ||
    child.scope.userId !== parent.scope.userId ||
    child.creationId !== parent.creationId ||
    child.creationDigest !== parent.creationDigest ||
    !p.delegation.allowed ||
    c.delegation.maxDepth >= p.delegation.maxDepth ||
    !serviceLicenseBeneficiary(p, child.issuer) ||
    (p.versions === 'pinned' &&
      (c.versions !== 'pinned' ||
        child.candidateId !== parent.candidateId ||
        child.candidateDigest !== parent.candidateDigest)) ||
    c.forms.some((f) => !p.forms.includes(f)) ||
    (p.hosts.kind === 'specified' &&
      (c.hosts.kind !== 'specified' ||
        c.hosts.ids.some((id) => p.hosts.kind !== 'specified' || !p.hosts.ids.includes(id)))) ||
    (p.beneficiaries.kind === 'subjects' &&
      (c.beneficiaries.kind !== 'subjects' ||
        c.beneficiaries.subjects.some((s) => !serviceLicenseBeneficiary(p, s)))) ||
    Date.parse(c.validFrom) < Date.parse(p.validFrom) ||
    (p.expiresAt !== null &&
      (c.expiresAt === null || Date.parse(c.expiresAt) > Date.parse(p.expiresAt)))
  )
    refused('Sublicense exceeds its parent authority');
}

export function serviceLicenseBasis(record: AgentServiceLicense): AuthorizationBasisRef {
  return {
    authority: record.authority,
    domain: 'agent',
    scope: record.scope,
    id: record.id,
    revision: '1',
    contentDigest: record.contentDigest
  };
}

/** Reads original immutable domain facts; no cache or second grant authority. */
export async function readServiceLicenseChain(
  reader: Reader,
  leaf: AgentServiceLicense,
  now = new Date(),
  options: {
    allowLeafRevoked?: boolean;
    checkLeafTime?: boolean;
    checkLeafReplacement?: boolean;
  } = {}
): Promise<{ licenses: AgentServiceLicense[]; basis: AuthorizationBasisRef[] }> {
  const licenses: AgentServiceLicense[] = [],
    basis: AuthorizationBasisRef[] = [],
    seen = new Set<string>();
  let current = validateServiceLicense(leaf);
  while (true) {
    if (seen.has(current.id) || licenses.length >= 33) refused('Invalid license delegation chain');
    seen.add(current.id);
    const isLeaf = licenses.length === 0;
    if (
      (!isLeaf || options.checkLeafTime !== false) &&
      (!Number.isFinite(now.getTime()) ||
        Date.parse(current.terms.validFrom) > now.getTime() ||
        (current.terms.expiresAt !== null && Date.parse(current.terms.expiresAt) <= now.getTime()))
    )
      refused('License ancestor is not currently effective');
    if (
      !(isLeaf && options.allowLeafRevoked) &&
      (await reader.getServiceLicenseRevocation(current.scope.tenantId, current.id))
    )
      refused('License ancestor is revoked');
    if (current.supersedes && !(isLeaf && options.checkLeafReplacement === false)) {
      const predecessor = await reader.getServiceLicense(
        current.scope.tenantId,
        current.supersedes.id
      );
      const receipt = await reader.getServiceLicenseRevocation(
        current.scope.tenantId,
        current.supersedes.id
      );
      assertServiceLicenseReplacement(predecessor, current, receipt);
      basis.push({
        authority: current.authority,
        domain: 'agent',
        scope: receipt!.scope,
        id: receipt!.id,
        revision: '1',
        contentDigest: receipt!.contentDigest
      });
    }
    licenses.push(current);
    basis.push(serviceLicenseBasis(current));
    if (!current.parent) return { licenses, basis };
    const parent = await reader.getServiceLicense(current.scope.tenantId, current.parent.id);
    if (!parent) refused('License ancestor is missing');
    assertServiceLicenseDelegation(parent, current);
    current = parent;
  }
}

import { expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import {
  AuthorizationPortService,
  authorizationSnapshotDigest,
  authorizationRequestDigest,
  type AuthorizationAuditStore
} from '@keeco/identity';
import {
  AgentServiceLicenseService,
  AgentPublicationPermissionEvaluator,
  AGENT_SERVICE_LICENSE_RESOURCE,
  AgentAdmissionService,
  CandidateConfigurationService,
  NativeAgentBuildService,
  ConstructionService,
  type AgentPlatformStore,
  type AgentServiceLicenseTerms
} from '@keeco/agent-platform';
import { seedAgentSource } from './agent-source-evidence.js';

export interface LicenseWorld {
  store: AgentPlatformStore;
  audit: AuthorizationAuditStore;
  reopen(): Promise<{ store: AgentPlatformStore; audit: AuthorizationAuditStore }>;
  close(): Promise<void>;
}
export async function licenseFixture(w: LicenseWorld, now: () => Date = () => new Date()) {
  const { scope, agent, author } = await seedAgentSource(w.store);
  const principal = {
    kind: 'account' as const,
    accountId: scope.userId,
    scope,
    proof: { kind: 'session' as const, sessionId: newEntityId() }
  };
  const customerScope = { tenantId: newEntityId(), userId: newEntityId() };
  const customer = {
    kind: 'account' as const,
    accountId: customerScope.userId,
    scope: customerScope,
    proof: { kind: 'session' as const, sessionId: newEntityId() }
  };
  const builder = new NativeAgentBuildService(w.store, async () => true);
  const admission = new AgentAdmissionService(
    w.store,
    new CandidateConfigurationService(w.store),
    async () => true
  );
  async function build() {
    const draft = (await w.store.getDraft(scope.tenantId, agent.id))!;
    const { candidate } = await builder.build(scope, {
      agentId: agent.id,
      expectedDraftVersion: draft.version
    });
    const result = await admission.requestAdmission(scope, {
      agentId: agent.id,
      candidateId: candidate.id
    });
    expect(result.decision.outcome).toBe('approved');
    return candidate;
  }
  const candidate = await build();
  let active = true,
    auditFailure = false,
    enterprise = false;
  const ctx = new Context();
  const port = new AuthorizationPortService(ctx, {
    hostAuthority: 'account',
    auditRequired: true,
    auditSink: (entry) => {
      if (auditFailure) throw new Error('audit offline');
      return w.audit.append(entry);
    }
  });
  const authority = {
    active: async () => active,
    activeIssuer: async () => active,
    authorize: async () => active,
    owner: async (creation: { creator: { kind: 'account' | 'local-owner'; id: string } }) =>
      enterprise ? { kind: 'enterprise' as const, id: scope.tenantId } : creation.creator
  };
  port.evaluator(
    AGENT_SERVICE_LICENSE_RESOURCE,
    new AgentPublicationPermissionEvaluator(w.store, 'account', authority, now)
  );
  const service = new AgentServiceLicenseService(w.store, port, w.audit, now);
  const terms: AgentServiceLicenseTerms = {
    versions: 'pinned',
    beneficiaries: { kind: 'authenticated' },
    forms: ['browser', 'a2a'],
    hosts: { kind: 'any' },
    validFrom: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    delegation: { allowed: false, maxDepth: 0 }
  };
  const input = {
    tenantId: scope.tenantId,
    candidateId: candidate.id,
    candidateDigest: candidate.candidateDigest,
    terms,
    idempotencyKey: newEntityId()
  };
  const use = {
    candidateId: candidate.id,
    candidateDigest: candidate.candidateDigest,
    form: 'a2a' as const,
    hostId: newEntityId()
  };
  return {
    ...w,
    scope,
    principal,
    customer,
    agent,
    author,
    candidate,
    build,
    ctx,
    port,
    service,
    authority,
    input,
    use,
    deactivate() {
      active = false;
    },
    failAudit() {
      auditFailure = true;
    },
    enterprise() {
      enterprise = true;
    }
  };
}

export function serviceLicenseContract(make: () => Promise<LicenseWorld>) {
  it('atomically replaces an explicit old license and narrows its effective scope without rewriting history', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const old = await f.service.issue(f.principal, f.input);
      const replacement = {
        ...f.input,
        idempotencyKey: newEntityId(),
        supersedes: { id: old.id, contentDigest: old.contentDigest },
        terms: { ...f.input.terms, forms: ['a2a'] as const }
      };
      const next = await f.service.issue(f.principal, {
        ...replacement,
        terms: { ...replacement.terms, forms: [...replacement.terms.forms] }
      });
      expect(await w.store.getServiceLicenseRevocation(f.scope.tenantId, old.id)).toMatchObject({
        licenseId: old.id,
        replacement: { id: next.id, contentDigest: next.contentDigest }
      });
      expect(await w.store.getServiceLicense(f.scope.tenantId, old.id)).toEqual(old);
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, old.id, f.use)).effect
      ).toBe('deny');
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, next.id, f.use)).effect
      ).toBe('allow');
      expect(
        (
          await f.service.authorizeUse(f.customer, f.scope.tenantId, next.id, {
            ...f.use,
            form: 'browser'
          })
        ).effect
      ).toBe('deny');
      const receipt = (await w.store.getServiceLicenseRevocation(f.scope.tenantId, old.id))!;
      expect(receipt.decisionId).toBe(next.decisionId);
      expect(receipt.evidence).toEqual(next.evidence);
      expect((await w.audit.readDecision(next.scope, next.decisionId))?.action).toBe(
        'agent.service-license.replace'
      );
      const reopened = await w.reopen();
      expect(await reopened.store.getServiceLicense(f.scope.tenantId, old.id)).toEqual(old);
      expect(await reopened.store.getServiceLicense(f.scope.tenantId, next.id)).toEqual(next);
      expect(await reopened.store.getServiceLicenseRevocation(f.scope.tenantId, old.id)).toEqual(
        receipt
      );
    } finally {
      await w.close();
    }
  });
  it('collapses replacement retries, rejects stale updates and never reactivates a revoked successor', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const old = await f.service.issue(f.principal, f.input);
      const command = {
        ...f.input,
        idempotencyKey: newEntityId(),
        supersedes: { id: old.id, contentDigest: old.contentDigest }
      };
      const next = await Promise.all(
        Array.from({ length: 3 }, () => f.service.issue(f.principal, command))
      );
      expect(new Set(next.map((n) => n.id)).size).toBe(1);
      await expect(
        f.service.issue(f.principal, { ...command, idempotencyKey: newEntityId() })
      ).rejects.toMatchObject({ code: 'agent_service_license_conflict' });
      await expect(
        f.service.issue(f.principal, { ...command, terms: { ...command.terms, forms: ['acp'] } })
      ).rejects.toMatchObject({ code: 'agent_service_license_conflict' });
      const successor = next[0]!;
      await f.service.revoke(f.principal, f.scope.tenantId, successor.id);
      expect(await f.service.issue(f.principal, command)).toEqual(successor);
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, successor.id, f.use)).effect
      ).toBe('deny');
    } finally {
      await w.close();
    }
  });
  it('replaces a pinned version through the same source root and requires its committed receipt for use', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const old = await f.service.issue(f.principal, f.input);
      const draft = (await w.store.getDraft(f.scope.tenantId, f.agent.id))!;
      await f.author.updateDraft({
        tenantId: f.scope.tenantId,
        agentId: f.agent.id,
        actor: f.scope.userId,
        expectedVersion: draft.version,
        spec: { ...draft.spec, instructions: { system: 'Updated licensed behavior' } }
      });
      const candidate = await f.build();
      const next = await f.service.issue(f.principal, {
        ...f.input,
        idempotencyKey: newEntityId(),
        candidateId: candidate.id,
        candidateDigest: candidate.candidateDigest,
        supersedes: { id: old.id, contentDigest: old.contentDigest }
      });
      const use = {
        ...f.use,
        candidateId: candidate.id,
        candidateDigest: candidate.candidateDigest
      };
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, next.id, use)).effect
      ).toBe('allow');
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, next.id, f.use)).effect
      ).toBe('deny');
      const original = w.store.getServiceLicenseRevocation.bind(w.store);
      const spy = vi
        .spyOn(w.store, 'getServiceLicenseRevocation')
        .mockImplementation((tenantId, id) =>
          id === old.id ? Promise.resolve(null) : original(tenantId, id)
        );
      try {
        expect(
          (await f.service.authorizeUse(f.customer, f.scope.tenantId, next.id, use)).effect
        ).not.toBe('allow');
      } finally {
        spy.mockRestore();
      }
    } finally {
      await w.close();
    }
  });
  it('allows only one competing replacement and leaves no losing license', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const old = await f.service.issue(f.principal, f.input);
      const commands = Array.from({ length: 3 }, () => ({
        ...f.input,
        idempotencyKey: newEntityId(),
        supersedes: { id: old.id, contentDigest: old.contentDigest }
      }));
      const results = await Promise.allSettled(
        commands.map((command) => f.service.issue(f.principal, command))
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      for (const [i, result] of results.entries()) {
        const saved = await w.store.findServiceLicenseByKey(
          f.scope.tenantId,
          commands[i]!.idempotencyKey
        );
        if (result.status === 'fulfilled') {
          expect(saved).toEqual(result.value);
          expect(
            (await w.store.getServiceLicenseRevocation(f.scope.tenantId, old.id))?.replacement?.id
          ).toBe(result.value.id);
        } else {
          expect(result.reason).toMatchObject({ code: 'agent_service_license_conflict' });
          expect(saved).toBeNull();
        }
      }
    } finally {
      await w.close();
    }
  });
  it('rejects revocation after approval before replacement commit, and rejects mismatched predecessor evidence', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const old = await f.service.issue(f.principal, f.input);
      const command = {
        ...f.input,
        idempotencyKey: newEntityId(),
        supersedes: { id: old.id, contentDigest: old.contentDigest }
      };
      await expect(
        f.service.issue(f.principal, {
          ...command,
          supersedes: { ...command.supersedes, contentDigest: `sha256:${'a'.repeat(64)}` }
        })
      ).rejects.toThrow();
      await expect(
        f.service.issue({ ...f.principal, accountId: f.customer.accountId }, command)
      ).rejects.toThrow();
      const service = new AgentServiceLicenseService(
        w.store,
        {
          authorize: async (request) => {
            const decision = await f.port.authorize(request);
            if (request.action === 'agent.service-license.replace')
              await f.service.revoke(f.principal, f.scope.tenantId, old.id);
            return decision;
          }
        },
        w.audit
      );
      await expect(service.issue(f.principal, command)).rejects.toMatchObject({
        code: 'agent_service_license_conflict'
      });
      expect(
        await w.store.findServiceLicenseByKey(f.scope.tenantId, command.idempotencyKey)
      ).toBeNull();
      expect(
        (await w.store.getServiceLicenseRevocation(f.scope.tenantId, old.id))?.replacement
      ).toBeUndefined();
    } finally {
      await w.close();
    }
  });
  it('requires the atomic writer and exact audited replacement pair, preserving caller input across waits', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const old = await f.service.issue(f.principal, f.input);
      const command = {
        ...f.input,
        idempotencyKey: newEntityId(),
        supersedes: { id: old.id, contentDigest: old.contentDigest },
        terms: { ...f.input.terms, forms: ['a2a'] as AgentServiceLicenseTerms['forms'] }
      };
      const spy = vi
        .spyOn(w.store, 'replaceServiceLicense')
        .mockRejectedValueOnce(new Error('before commit'));
      let pair: Parameters<AgentPlatformStore['replaceServiceLicense']>;
      try {
        const pending = f.service.issue(f.principal, command);
        command.terms.forms.push('acp');
        command.supersedes.id = newEntityId();
        await expect(pending).rejects.toThrow('before commit');
        pair = spy.mock.calls[0]!;
      } finally {
        spy.mockRestore();
      }
      const [next, receipt] = pair;
      expect(next.terms.forms).toEqual(['a2a']);
      expect(next.supersedes?.id).toBe(old.id);
      await expect(w.store.insertServiceLicense(next)).rejects.toThrow('atomic receipt');
      await expect(w.store.insertServiceLicenseRevocation(receipt)).rejects.toThrow(
        'atomic receipt'
      );
      const { contentDigest: _digest, ...snapshot } = receipt;
      const broken = { ...snapshot, replacement: { ...snapshot.replacement!, id: newEntityId() } };
      await expect(
        w.store.replaceServiceLicense(next, {
          ...broken,
          contentDigest: authorizationSnapshotDigest(broken)
        })
      ).rejects.toThrow();
      const terms: AgentServiceLicenseTerms = { ...next.terms, forms: ['a2a', 'acp'] };
      const commandDigest = authorizationSnapshotDigest({
        tenantId: next.scope.tenantId,
        candidateId: next.candidateId,
        candidateDigest: next.candidateDigest,
        terms,
        idempotencyKey: next.idempotencyKey,
        issuer: next.issuer,
        supersedes: next.supersedes
      });
      const evidence = {
        ...next.evidence,
        confirmedScopeDigest: authorizationRequestDigest({
          principal: f.principal,
          action: 'agent.service-license.replace',
          resource: { type: AGENT_SERVICE_LICENSE_RESOURCE, id: old.id, scope: old.scope },
          context: {
            argumentsDigest: commandDigest,
            licenseReplacement: {
              expectedDigest: old.contentDigest,
              candidateId: next.candidateId,
              candidateDigest: next.candidateDigest
            }
          }
        })
      };
      const { contentDigest: _nextDigest, ...nextSnapshot } = next;
      const forgedSnapshot = { ...nextSnapshot, terms, commandDigest, evidence };
      const forged = {
        ...forgedSnapshot,
        contentDigest: authorizationSnapshotDigest(forgedSnapshot)
      };
      const forgedReceipt = {
        ...snapshot,
        evidence,
        replacement: {
          ...snapshot.replacement!,
          contentDigest: forged.contentDigest,
          commandDigest
        }
      };
      await expect(
        w.store.replaceServiceLicense(forged, {
          ...forgedReceipt,
          contentDigest: authorizationSnapshotDigest(forgedReceipt)
        })
      ).rejects.toThrow('需要匹配的持久化许可授权。');
      expect(await w.store.getServiceLicenseRevocation(f.scope.tenantId, old.id)).toBeNull();
      expect(
        await w.store.findServiceLicenseByKey(f.scope.tenantId, command.idempotencyKey)
      ).toBeNull();
      expect(await w.store.replaceServiceLicense(next, receipt)).toEqual(next);
    } finally {
      await w.close();
    }
  });
  it('issues broad permission once, permits a different authenticated subject and reconstructs original durable evidence', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const license = await f.service.issue(f.principal, f.input);
      expect(license.issuer.id).toBe(f.principal.accountId);
      expect(license.terms.beneficiaries.kind).toBe('authenticated');
      expect(await f.service.issue(f.principal, f.input)).toEqual(license);
      const used = await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, f.use);
      expect(used.effect).toBe('allow');
      expect(
        used.evidence?.basis.some(
          (b) => b.id === license.id && b.contentDigest === license.contentDigest
        )
      ).toBe(true);
      expect(JSON.stringify(license)).not.toContain(f.principal.proof.sessionId);
      expect(JSON.stringify(license)).not.toContain(f.customer.proof.sessionId);
      await expect(
        f.service.issue(f.principal, { ...f.input, terms: { ...f.input.terms, forms: ['acp'] } })
      ).rejects.toMatchObject({ code: 'agent_service_license_conflict' });
      const reopened = await w.reopen();
      expect(await reopened.store.getServiceLicense(f.scope.tenantId, license.id)).toEqual(license);
      expect(
        (await reopened.audit.readDecision(license.scope, license.decisionId))?.evidence
      ).toEqual(license.evidence);
      expect(
        await reopened.store.getServiceLicense(f.customer.scope.tenantId, license.id)
      ).toBeNull();
    } finally {
      await w.close();
    }
  });
  it('cannot reuse an original audited decision to persist broader license conditions', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const license = await f.service.issue(f.principal, {
        ...f.input,
        terms: { ...f.input.terms, forms: ['a2a'] }
      });
      const { contentDigest: _old, ...snapshot } = license;
      const changed = {
        ...snapshot,
        id: newEntityId(),
        idempotencyKey: newEntityId(),
        terms: { ...snapshot.terms, forms: ['a2a', 'acp'] as const }
      };
      await expect(
        w.store.insertServiceLicense({
          ...changed,
          terms: { ...changed.terms, forms: [...changed.terms.forms] },
          contentDigest: authorizationSnapshotDigest(changed)
        })
      ).rejects.toThrow();
      const commandDigest = authorizationSnapshotDigest({
        tenantId: changed.scope.tenantId,
        candidateId: changed.candidateId,
        candidateDigest: changed.candidateDigest,
        terms: changed.terms,
        idempotencyKey: changed.idempotencyKey,
        issuer: changed.issuer
      });
      const forged = {
        ...changed,
        commandDigest,
        terms: { ...changed.terms, forms: [...changed.terms.forms] },
        evidence: {
          ...changed.evidence,
          confirmedScopeDigest: authorizationRequestDigest({
            principal: f.principal,
            action: 'agent.service-license.issue',
            resource: {
              type: AGENT_SERVICE_LICENSE_RESOURCE,
              id: changed.candidateId,
              scope: changed.scope
            },
            context: { argumentsDigest: commandDigest }
          })
        }
      };
      await expect(
        w.store.insertServiceLicense({
          ...forged,
          contentDigest: authorizationSnapshotDigest(forged)
        })
      ).rejects.toThrow();
      expect(
        await w.store.findServiceLicenseByKey(f.scope.tenantId, changed.idempotencyKey)
      ).toBeNull();
    } finally {
      await w.close();
    }
  });
  it('serializes competing issue/revoke retries and keeps a revoked license revoked on replay', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const records = await Promise.all(
        Array.from({ length: 3 }, () => f.service.issue(f.principal, f.input))
      );
      expect(new Set(records.map((r) => r.id)).size).toBe(1);
      const license = records[0]!;
      const revocations = await Promise.all(
        Array.from({ length: 3 }, () => f.service.revoke(f.principal, f.scope.tenantId, license.id))
      );
      expect(new Set(revocations.map((r) => r.id)).size).toBe(1);
      expect(await f.service.issue(f.principal, f.input)).toEqual(license);
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, f.use)).effect
      ).toBe('deny');
    } finally {
      await w.close();
    }
  });
  it('does not let an all-version license cover a later import with unverified upstream rights', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const license = await f.service.issue(f.principal, {
        ...f.input,
        terms: { ...f.input.terms, versions: 'all-versions' }
      });
      const draft = (await w.store.getDraft(f.scope.tenantId, f.agent.id))!;
      const construction = new ConstructionService(w.store, { coordinator: { dispatch() {} } });
      const { run } = await construction.startConstruction(f.scope, {
        agentId: f.agent.id,
        expectedDraftVersion: draft.version,
        idempotencyKey: 'later-external-import',
        source: {
          kind: 'template',
          version: 'template/v1',
          template: { revisionDigest: `sha256:${'a'.repeat(64)}`, spec: draft.spec }
        }
      });
      await construction.executeConstruction(f.scope.tenantId, run.id);
      const imported = await f.build();
      await expect(
        f.service.issue(f.principal, {
          ...f.input,
          idempotencyKey: newEntityId(),
          candidateId: imported.id,
          candidateDigest: imported.candidateDigest,
          supersedes: { id: license.id, contentDigest: license.contentDigest }
        })
      ).rejects.toThrow();
      expect(await w.store.getServiceLicenseRevocation(f.scope.tenantId, license.id)).toBeNull();
      const used = await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, {
        ...f.use,
        candidateId: imported.id,
        candidateDigest: imported.candidateDigest
      });
      expect(used.effect).toBe('deny');
      expect(used.evidence?.basis.some((b) => b.id === license.id)).toBe(true);
      await expect(
        f.service.issue(f.principal, {
          ...f.input,
          idempotencyKey: newEntityId(),
          candidateId: imported.id,
          candidateDigest: imported.candidateDigest
        })
      ).rejects.toThrow();
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, f.use)).effect
      ).toBe('allow');
    } finally {
      await w.close();
    }
  });
  it('keeps beneficiary, host, service form, version and expiry bounds independent', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const license = await f.service.issue(f.principal, {
        ...f.input,
        terms: {
          ...f.input.terms,
          beneficiaries: {
            kind: 'subjects',
            subjects: [{ kind: 'account', id: f.customer.accountId }]
          },
          hosts: { kind: 'specified', ids: [f.use.hostId] },
          forms: ['a2a']
        }
      });
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, f.use)).effect
      ).toBe('allow');
      expect(
        (await f.service.authorizeUse(f.principal, f.scope.tenantId, license.id, f.use)).effect
      ).toBe('deny');
      expect(
        (
          await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, {
            ...f.use,
            hostId: newEntityId()
          })
        ).effect
      ).toBe('deny');
      expect(
        (
          await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, {
            ...f.use,
            form: 'browser'
          })
        ).effect
      ).toBe('deny');
      const expired = await f.service.issue(f.principal, {
        ...f.input,
        idempotencyKey: newEntityId(),
        terms: {
          ...f.input.terms,
          validFrom: new Date(Date.now() - 120000).toISOString(),
          expiresAt: new Date(Date.now() - 60000).toISOString()
        }
      });
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, expired.id, f.use)).effect
      ).toBe('deny');
      const draft = (await w.store.getDraft(f.scope.tenantId, f.agent.id))!;
      await f.author.updateDraft({
        tenantId: f.scope.tenantId,
        agentId: f.agent.id,
        actor: f.scope.userId,
        expectedVersion: draft.version,
        spec: { ...draft.spec, instructions: { system: 'New behavior' } }
      });
      const changed = await f.build();
      expect(
        (
          await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, {
            ...f.use,
            candidateId: changed.id,
            candidateDigest: changed.candidateDigest
          })
        ).effect
      ).toBe('deny');
    } finally {
      await w.close();
    }
  });
  it('allows explicitly covered future versions and observes permanent revocation without rewriting the original', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      const license = await f.service.issue(f.principal, {
        ...f.input,
        terms: { ...f.input.terms, versions: 'all-versions' }
      });
      const draft = (await w.store.getDraft(f.scope.tenantId, f.agent.id))!;
      await f.author.updateDraft({
        tenantId: f.scope.tenantId,
        agentId: f.agent.id,
        actor: f.scope.userId,
        expectedVersion: draft.version,
        spec: { ...draft.spec, instructions: { system: 'New version' } }
      });
      const changed = await f.build();
      const use = { ...f.use, candidateId: changed.id, candidateDigest: changed.candidateDigest };
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, use)).effect
      ).toBe('allow');
      const revoked = await f.service.revoke(f.principal, f.scope.tenantId, license.id);
      expect(await f.service.revoke(f.principal, f.scope.tenantId, license.id)).toEqual(revoked);
      expect(
        (await f.service.authorizeUse(f.customer, f.scope.tenantId, license.id, use)).effect
      ).toBe('deny');
      expect(await w.store.getServiceLicense(f.scope.tenantId, license.id)).toEqual(license);
      const reopened = await w.reopen();
      expect(
        await reopened.store.getServiceLicenseRevocation(f.scope.tenantId, license.id)
      ).toEqual(revoked);
      expect((await reopened.audit.readDecision(revoked.scope, revoked.decisionId))?.effect).toBe(
        'allow'
      );
    } finally {
      await w.close();
    }
  });
  it('refuses author strings, ordinary managers, enterprise ownership, inactive identities and missing audit', async () => {
    const w = await make();
    try {
      const f = await licenseFixture(w);
      await expect(
        f.service.issue({ ...f.principal, accountId: f.customer.accountId }, f.input)
      ).rejects.toThrow();
      f.enterprise();
      await expect(f.service.issue(f.principal, f.input)).rejects.toThrow();
      expect(
        await w.store.findServiceLicenseByKey(f.scope.tenantId, f.input.idempotencyKey)
      ).toBeNull();
    } finally {
      await w.close();
    }
    const a = await make();
    try {
      const f = await licenseFixture(a);
      f.deactivate();
      await expect(f.service.issue(f.principal, f.input)).rejects.toThrow();
      expect(
        await a.store.findServiceLicenseByKey(f.scope.tenantId, f.input.idempotencyKey)
      ).toBeNull();
    } finally {
      await a.close();
    }
    const b = await make();
    try {
      const f = await licenseFixture(b);
      f.failAudit();
      await expect(f.service.issue(f.principal, f.input)).rejects.toThrow();
      expect(
        await b.store.findServiceLicenseByKey(f.scope.tenantId, f.input.idempotencyKey)
      ).toBeNull();
    } finally {
      await b.close();
    }
  });
}

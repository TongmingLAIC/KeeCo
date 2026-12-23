import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  bindingClosureDigest,
  buildExecutionBinding,
  isBindingIntact,
  nativeSessionInstructions,
  sessionExecutionInstructions
} from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import {
  AGENT_IDS,
  bindingOf,
  makeAuthority,
  PRINCIPAL,
  refusalOf,
  releaseView,
  submit
} from './fixtures.js';

// ---------------------------------------------------------------------------
// Defect 4: inheritance cross-checks
// ---------------------------------------------------------------------------

describe('execution-binding authority: inheritance cross-checks (round-4 defect 4)', () => {
  it('seals new Session guidance and preserves unversioned instructions across continuation', async () => {
    const fixture = makeAuthority({ deps: () => ({ sessionGuidanceVersion: 2 }) });
    const { sessionGuidanceVersion, closureDigest, ...facts } = bindingOf(await submit(fixture));
    expect(sessionGuidanceVersion).toBe(2);
    expect(isBindingIntact({ ...facts, closureDigest })).toBe(false);
    const legacy = buildExecutionBinding(facts);
    expect(legacy).toEqual({ ...facts, closureDigest: bindingClosureDigest(facts) });
    const principal = { ...PRINCIPAL, source: 'automation' as const };
    const continued = bindingOf(await submit(fixture, { existing: legacy, principal }));
    expect(continued).not.toHaveProperty('sessionGuidanceVersion');
    expect(isBindingIntact(continued)).toBe(true);
    // Replay authenticates the exact model input, including whitespace.
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    expect(digest(nativeSessionInstructions(continued.sessionGuidanceVersion, false))).toBe(
      'c3d1917e58dd9c85d992ad1d9df2954f5da87699775ba8f8d32a6b0a30efeb1e'
    );
    expect(digest(nativeSessionInstructions(continued.sessionGuidanceVersion, true))).toBe(
      'cda41792d614af3339f543997fbe5492e16a1a54e60be2c6363256b957bc934b'
    );
    expect(digest(sessionExecutionInstructions(continued))).toBe(
      '2e850c6b59809ff2353561a5ab1f847feea2de0e77a718b66f8c7e5148adc1f5'
    );
  });

  it('keeps the result budget and message rules sealed across host upgrades and rollbacks', async () => {
    const enabled = makeAuthority({ deps: () => ({ sessionContinuityVersion: 1 }) });
    const sealed = bindingOf(await submit(enabled));
    expect(sealed.sessionContinuityVersion).toBe(1);
    const principal = { ...PRINCIPAL, source: 'automation' as const };
    const disabled = makeAuthority();
    expect(
      bindingOf(await submit(disabled, { existing: sealed, principal })).sessionContinuityVersion
    ).toBe(1);
    const legacy = bindingOf(await submit(disabled));
    expect(bindingOf(await submit(enabled, { existing: legacy, principal }))).not.toHaveProperty(
      'sessionContinuityVersion'
    );
    const { closureDigest, ...facts } = sealed;
    Reflect.set(facts, 'sessionContinuityVersion', 2);
    expect(isBindingIntact({ ...facts, closureDigest })).toBe(false);
    expect(() => buildExecutionBinding(facts)).toThrow('invalid_session_continuity_version');
    expect(isBindingIntact({ ...facts, closureDigest: bindingClosureDigest(facts) })).toBe(false);
  });

  it('refuses unknown guidance even with a matching closure digest', async () => {
    const fixture = makeAuthority();
    const { closureDigest, ...facts } = bindingOf(await submit(fixture));
    Reflect.set(facts, 'sessionGuidanceVersion', 99);
    expect(() => buildExecutionBinding(facts)).toThrow('invalid_session_guidance_version');
    const existing = { ...facts, closureDigest: bindingClosureDigest(facts) };
    expect(existing.closureDigest).not.toBe(closureDigest);
    expect(refusalOf(await submit(fixture, { existing })).reason).toBe('binding_digest_drift');
  });

  it('accepts fresh verification of the same local owner without widening owner, device or channel', async () => {
    const fixture = makeAuthority();
    const proof = {
      kind: 'local-owner' as const,
      ownerId: newEntityId(),
      deviceId: newEntityId(),
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: '2026-11-12T00:00:00Z'
      }
    };
    const principal = {
      ...PRINCIPAL,
      source: 'trusted-local' as const,
      localOwnerAuthentication: proof
    };
    const sealed = bindingOf(await submit(fixture, { principal }));
    const fresh = {
      ...principal,
      localOwnerAuthentication: {
        ...proof,
        proof: { ...proof.proof, verifiedAt: '2026-11-12T01:00:00Z' }
      }
    };
    const continued = bindingOf(await submit(fixture, { existing: sealed, principal: fresh }));
    expect(continued.principal).toEqual(fresh);
    expect(continued.tools).toEqual(sealed.tools);
    expect(continued.model).toEqual(sealed.model);
    for (const changed of [
      { ...proof, ownerId: newEntityId() },
      { ...proof, deviceId: newEntityId() },
      { ...proof, proof: { ...proof.proof, channel: 'loopback' as const } }
    ]) {
      expect(
        refusalOf(
          await submit(fixture, {
            existing: sealed,
            principal: { ...principal, localOwnerAuthentication: changed }
          })
        ).reason
      ).toBe('principal_missing');
    }
  });
  it('reseals answer continuation provenance without changing its resource pins', async () => {
    const fixture = makeAuthority({ deps: () => ({ sessionGuidanceVersion: 1 }) });
    const sealed = bindingOf(await submit(fixture));
    const principal = { ...PRINCIPAL, source: 'automation' as const };
    const continued = bindingOf(await submit(fixture, { existing: sealed, principal }));
    expect(continued.principal).toEqual(principal);
    expect(continued.bindingId).not.toBe(sealed.bindingId);
    expect(continued.closureDigest).not.toBe(sealed.closureDigest);
    expect(continued.sessionGuidanceVersion).toBe(1);
    expect(nativeSessionInstructions(continued.sessionGuidanceVersion, true)).toBe(
      nativeSessionInstructions(undefined, true)
    );
    expect(continued.model).toEqual(sealed.model);
    expect(continued.tools).toEqual(sealed.tools);
    expect(continued.skills).toEqual(sealed.skills);
    expect(continued.budget).toEqual(sealed.budget);
    expect(sealed.principal).toEqual(PRINCIPAL);
    fixture.state.accounts.set(PRINCIPAL.subject.id, 'disabled');
    expect(refusalOf(await submit(fixture, { existing: sealed, principal })).reason).toBe(
      'account_disabled'
    );
  });

  it('does not treat a changed delegation as a provenance-only continuation', async () => {
    const fixture = makeAuthority();
    const sealed = bindingOf(await submit(fixture));
    expect(
      refusalOf(
        await submit(fixture, {
          existing: sealed,
          principal: {
            ...PRINCIPAL,
            source: 'automation',
            delegatedBy: { source: 'http-session', subject: { kind: 'user', id: 'someone-else' } }
          }
        })
      ).reason
    ).toBe('principal_missing');
  });

  it('returns the SAME binding for the same principal/scope/agent', async () => {
    const fixture = makeAuthority();
    const first = bindingOf(await submit(fixture));
    const again = await submit(fixture, { existing: first });
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.binding).toBe(first);
  });

  it('refuses cross-principal continuation before any authority call', async () => {
    const fixture = makeAuthority();
    const sealed = bindingOf(await submit(fixture));
    const callsBefore = fixture.state.modelLog.length;
    const refusal = refusalOf(
      await submit(fixture, {
        existing: sealed,
        principal: { ...PRINCIPAL, subject: { kind: 'user', id: 'usr_other00000001' } }
      })
    );
    expect(refusal.reason).toBe('principal_missing');
    expect(refusal.message).toContain('different principal');
    expect(fixture.state.modelLog.length).toBe(callsBefore);
  });

  it('refuses cross-scope continuation', async () => {
    const fixture = makeAuthority();
    const sealed = bindingOf(await submit(fixture));
    const refusal = refusalOf(
      await submit(fixture, {
        existing: sealed,
        scope: { tenantId: 'other-tenant', workspaceId: 'default' }
      })
    );
    expect(refusal.reason).toBe('principal_missing');
    expect(refusal.message).toContain('scope');
  });

  it('refuses agent-mismatch continuation in both directions', async () => {
    const pinned = makeAuthority({ release: releaseView() });
    const sealedAgentRun = bindingOf(
      await submit(pinned, {
        agent: { agentId: AGENT_IDS.agentId, installationId: AGENT_IDS.installationId }
      })
    );
    expect(sealedAgentRun).not.toHaveProperty('sessionGuidanceVersion');
    // Different installation on the continuation.
    expect(
      refusalOf(
        await submit(pinned, {
          existing: sealedAgentRun,
          agent: { agentId: AGENT_IDS.agentId, installationId: 'ins_other00001' }
        })
      ).reason
    ).toBe('agent_pin_drift');
    // Continuation declares no agent at all.
    expect(refusalOf(await submit(pinned, { existing: sealedAgentRun })).reason).toBe(
      'agent_pin_drift'
    );

    // Sealed free run + agent-bearing continuation refuses too.
    const free = makeAuthority({ release: releaseView() });
    const sealedFreeRun = bindingOf(await submit(free));
    expect(
      refusalOf(
        await submit(free, {
          existing: sealedFreeRun,
          agent: { agentId: AGENT_IDS.agentId, installationId: AGENT_IDS.installationId }
        })
      ).reason
    ).toBe('agent_pin_drift');
  });

  it('still revalidates inherited facts: a dead account refuses the continuation', async () => {
    const fixture = makeAuthority();
    const sealed = bindingOf(await submit(fixture));
    fixture.state.accounts.set(PRINCIPAL.subject.id, 'disabled');
    expect(refusalOf(await submit(fixture, { existing: sealed })).reason).toBe('account_disabled');
  });
});

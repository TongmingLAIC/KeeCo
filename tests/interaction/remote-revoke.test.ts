import { describe, expect, it } from 'vitest';
import {
  pairedCredential,
  possessionProof,
  makeEnvelope,
  makeLink
} from './helpers/remote-harness.js';

/**
 * WP10 revocation and pairing discipline: pairing codes are
 * single-use and expiring; the node credential is a separate revocable
 * secret; possession proves per handshake; revocation epoch moves; the
 * authority-domain scope refuses out-of-scope envelopes; a disconnect fails
 * closed without any revocation at all (the node's own watchdog).
 *
 * Pairing mutations go through the (async) PairingStore port — the same
 * discipline the PG-backed store implements — while possession verification
 * on the hot path stays synchronous.
 */

describe('remote node pairing and revocation (WP10 steps 1–2)', () => {
  it('a paired credential proves possession; a wrong proof refuses', async () => {
    const { authority, claims, secret } = await pairedCredential();
    const nonce = 'nonce-1';
    const verified = authority.verifyPossession({
      nodeId: claims.nodeId,
      nonce,
      proof: possessionProof(secret, nonce),
      now: 2_000
    });
    expect(verified.status).toBe('verified');
    const refused = authority.verifyPossession({
      nodeId: claims.nodeId,
      nonce,
      proof: possessionProof('not-the-secret', nonce),
      now: 2_000
    });
    expect(refused).toEqual({ status: 'refused', reason: 'credential_unknown' });
  });

  it('refuses 64-character non-hex proofs without throwing RangeError from timingSafeEqual', async () => {
    const { authority, claims, secret } = await pairedCredential();
    const nonce = 'nonce-non-hex';
    const valid = possessionProof(secret, nonce);

    for (const badProof of ['z'.repeat(valid.length), `${valid.slice(0, -2)}zz`]) {
      expect(
        authority.verifyPossession({
          nodeId: claims.nodeId,
          nonce,
          proof: badProof,
          now: 2_000
        })
      ).toEqual({ status: 'refused', reason: 'credential_unknown' });

      expect(
        authority.verifyDelegation({
          nodeId: claims.nodeId,
          material: nonce,
          proof: badProof,
          now: 2_000
        })
      ).toEqual({ status: 'refused', reason: 'credential_unknown' });
    }
  });

  it('revocation refuses possession and moves the account epoch', async () => {
    const { authority, claims, secret } = await pairedCredential();
    const before = await authority.accountEpoch(claims.accountId);
    expect(await authority.revoke({ nodeId: claims.nodeId, reason: 'user', now: 3_000 })).toBe(
      true
    );
    expect(await authority.accountEpoch(claims.accountId)).not.toBe(before);
    const refused = authority.verifyPossession({
      nodeId: claims.nodeId,
      nonce: 'n',
      proof: possessionProof(secret, 'n'),
      now: 3_001
    });
    expect(refused).toEqual({ status: 'refused', reason: 'credential_revoked' });
  });

  it('a pairing code is single-use; a consumed or expired code never issues again', async () => {
    const { authority } = await pairedCredential();
    // Reuse the same authority: issue a fresh code, consume twice.
    const issue = await authority.issuePairing({
      accountId: 'acct-1',
      deviceId: 'dev-1',
      kinds: ['computer'],
      providers: ['cua'],
      authorityDomain: 'other.domain',
      ttlMs: 500,
      now: 1_000
    });
    const first = await authority.consumePairing({
      code: issue.code,
      nodeId: 'node-x',
      now: 1_100
    });
    expect(first.status).toBe('issued');
    const second = await authority.consumePairing({
      code: issue.code,
      nodeId: 'node-y',
      now: 1_100
    });
    expect(second).toEqual({ status: 'refused', reason: 'pairing_mismatch' });
    // An expired code is refused on its own terms.
    const late = await authority.issuePairing({
      accountId: 'acct-1',
      deviceId: 'dev-1',
      kinds: ['computer'],
      providers: ['cua'],
      authorityDomain: 'other.domain',
      ttlMs: 100,
      now: 1_000
    });
    const expired = await authority.consumePairing({
      code: late.code,
      nodeId: 'node-z',
      now: 2_000
    });
    expect(expired).toEqual({ status: 'refused', reason: 'pairing_expired' });
  });

  it('scope narrowing: the same secret now verifies with the narrowed claims', async () => {
    const { authority, claims, secret } = await pairedCredential();
    const narrowed = await authority.narrowScope({
      nodeId: claims.nodeId,
      accountId: claims.accountId,
      deviceId: claims.deviceId,
      kinds: claims.kinds,
      providers: claims.providers,
      authorityDomain: 'narrowed.domain'
    });
    expect(narrowed!.authorityDomain).toBe('narrowed.domain');
    const nonce = 'narrowed-nonce';
    const verified = authority.verifyPossession({
      nodeId: claims.nodeId,
      nonce,
      proof: possessionProof(secret, nonce),
      now: 2_000
    });
    expect(verified.status).toBe('verified');
    if (verified.status === 'verified')
      expect(verified.claims.authorityDomain).toBe('narrowed.domain');
  });

  it('an envelope from a different authority domain is refused (scope check beyond TLS)', async () => {
    const harness = makeLink();
    const envelope = makeEnvelope({
      secret: harness.secret,
      overrides: { authorityDomain: 'some.other.domain' }
    });
    const result = await harness.link.handle({ type: 'envelope', envelope });
    expect(result).toEqual({ handled: false, refusal: { kind: 'authority_domain' } });
    expect(harness.executor.calls).toHaveLength(0);
  });

  it('a forged delegation proof is refused fail-closed', async () => {
    const harness = makeLink();
    const envelope = makeEnvelope({ secret: harness.secret });
    const forged = { ...envelope, proof: 'ab'.repeat(32) };
    const result = await harness.link.handle({ type: 'envelope', envelope: forged });
    expect(result).toEqual({ handled: false, refusal: { kind: 'proof' } });
    expect(harness.executor.calls).toHaveLength(0);
  });

  it('an unknown protocol version is rejected at the wire, fail-closed', async () => {
    const harness = makeLink();
    const envelope = makeEnvelope({ secret: harness.secret });
    const future = { ...envelope, protocolVersion: 2 };
    const result = await harness.link.handle({ type: 'envelope', envelope: future });
    // The schema literal (v1) rejects the v2 message outright; the internal
    // protocol branch exists for explicitly versioned evolution.
    expect(result).toEqual({ handled: false, refusal: { kind: 'unknown_message' } });
    expect(harness.executor.calls).toHaveLength(0);
  });

  it('credentialSecret fails closed after revocation', async () => {
    const { authority, claims } = await pairedCredential();
    expect(authority.credentialSecret(claims.nodeId)).not.toBeNull();
    expect(
      await authority.revoke({ nodeId: claims.nodeId, reason: 'device_blocked', now: 3_000 })
    ).toBe(true);
    expect(authority.credentialSecret(claims.nodeId)).toBeNull();
    expect(authority.credentialSecret(claims.nodeId, 3_000)).toBeNull();
  });

  it('narrowScope refuses revoked credentials without mutating stored claims and rejects account/device rebinding', async () => {
    const { authority, claims } = await pairedCredential();
    expect(
      await authority.narrowScope({
        nodeId: claims.nodeId,
        accountId: 'foreign-account',
        deviceId: claims.deviceId,
        kinds: claims.kinds,
        providers: claims.providers,
        authorityDomain: claims.authorityDomain
      })
    ).toBeNull();
    expect(
      await authority.narrowScope({
        nodeId: claims.nodeId,
        accountId: claims.accountId,
        deviceId: 'other-device',
        kinds: claims.kinds,
        providers: claims.providers,
        authorityDomain: claims.authorityDomain
      })
    ).toBeNull();
    expect(authority.nodeOverview(claims.nodeId)?.claims.accountId).toBe(claims.accountId);
    expect(authority.nodeOverview(claims.nodeId)?.claims.deviceId).toBe(claims.deviceId);

    expect(await authority.revoke({ nodeId: claims.nodeId, reason: 'user', now: 3_000 })).toBe(
      true
    );
    const narrowedAfterRevoke = await authority.narrowScope({
      nodeId: claims.nodeId,
      accountId: claims.accountId,
      deviceId: claims.deviceId,
      kinds: claims.kinds,
      providers: ['mutated-provider'],
      authorityDomain: 'mutated.domain'
    });
    expect(narrowedAfterRevoke).toBeNull();
    expect(authority.nodeOverview(claims.nodeId)?.claims.providers).toEqual(claims.providers);
    expect(authority.nodeOverview(claims.nodeId)?.claims.authorityDomain).toBe(
      claims.authorityDomain
    );
  });

  it('fails closed on non-finite timestamps during pairing, possession verification, and secret lookup', async () => {
    const { authority, claims, secret } = await pairedCredential();
    await expect(
      authority.issuePairing({
        accountId: claims.accountId,
        deviceId: claims.deviceId,
        kinds: claims.kinds,
        providers: claims.providers,
        authorityDomain: claims.authorityDomain,
        ttlMs: Number.NaN,
        now: 1_000
      })
    ).rejects.toThrow();

    await authority.revoke({ nodeId: claims.nodeId, reason: 'compromised', now: 3_000 });
    const proof = possessionProof(secret, 'nonce-nan');
    expect(
      authority.verifyPossession({
        nodeId: claims.nodeId,
        nonce: 'nonce-nan',
        proof,
        now: Number.NaN
      })
    ).toEqual({ status: 'refused', reason: 'credential_revoked' });
    expect(authority.credentialSecret(claims.nodeId, Number.NaN)).toBeNull();

    const issued = await authority.issuePairing({
      accountId: claims.accountId,
      deviceId: claims.deviceId,
      kinds: claims.kinds,
      providers: claims.providers,
      authorityDomain: claims.authorityDomain,
      ttlMs: 1_000,
      now: 1_000
    });
    expect(
      await authority.consumePairing({ code: issued.code, nodeId: 'node-nan', now: Number.NaN })
    ).toEqual({ status: 'refused', reason: 'pairing_expired' });
  });

  it('fails closed on deadline check when node clock returns a non-finite timestamp', async () => {
    const harness = makeLink();
    harness.nowMs.value = Number.NaN;
    const envelope = makeEnvelope({ secret: harness.secret });
    const result = await harness.link.handle({ type: 'envelope', envelope });
    expect(result).toEqual({ handled: false, refusal: { kind: 'deadline' } });
    expect(harness.executor.calls).toHaveLength(0);
  });
});

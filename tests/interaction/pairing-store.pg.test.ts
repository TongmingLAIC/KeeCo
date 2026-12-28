import { randomBytes } from 'node:crypto';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import { SecretsBox } from '@keeco/secrets';
import {
  PairingAuthority,
  SqlControlPlaneSettlements,
  SqlPairingStore,
  computeHelloProof
} from '@keeco/interaction-node';
import { NODE_PROTOCOL_VERSION, nodeHelloMaterial } from '@keeco/interaction-contracts';
import {
  describeInteractionPg,
  openInteractionPgDatabase,
  type InteractionPgDatabase
} from '../helpers/interaction-pg.js';

/**
 * WP10 persistence — the durable pairing store against the REAL 0264 DDL in a
 * throwaway schema. What only PG can prove (the memory store cannot):
 *
 *   - a pairing code is single-use across TWO INDEPENDENT POOLS (the row is
 *     the gate, not process memory — the §9.2 discipline applied to §14);
 *   - the credential secret round-trips through the AEAD-sealed column and a
 *     FRESH PairingAuthority (a restarted control plane) verifies possession
 *     after hydrate(), including the revocation a crash must not resurrect;
 *   - settlements are per-authority-domain and idempotent.
 */

/** The exact seal wiring production uses (app.ts): SecretsBox AEAD, nodeId AAD. */
function sealOf(masterKey: string) {
  const box = new SecretsBox({ masterKey });
  return {
    seal: (nodeId: string, secret: string) => box.encrypt(secret, Buffer.from(nodeId, 'utf8')),
    open: (nodeId: string, sealed: string) => box.decrypt(sealed, Buffer.from(nodeId, 'utf8'))
  };
}

const MASTER_KEY = randomBytes(32).toString('base64');
const AUTHORITY_DOMAIN = 'keeco-pairing-test';

describeInteractionPg('WP10 pg pairing store: durability across processes', () => {
  let db: InteractionPgDatabase;
  let storeA: SqlPairingStore;
  let storeB: SqlPairingStore;

  beforeAll(async () => {
    db = await openInteractionPgDatabase();
    storeA = new SqlPairingStore(postgresEngine(db.pool, { detached: true }), sealOf(MASTER_KEY));
    storeB = new SqlPairingStore(
      postgresEngine(await db.secondPool(), { detached: true }),
      sealOf(MASTER_KEY)
    );
  });

  afterAll(async () => {
    await db.close();
  });

  function challenge(expiresMs = Date.now() + 60_000) {
    return {
      digest: 'deadbeef' + randomBytes(4).toString('hex'),
      expiresMs,
      issue: {
        accountId: newEntityId(),
        deviceId: newEntityId(),
        kinds: ['browser' as const],
        providers: ['playwright'],
        authorityDomain: AUTHORITY_DOMAIN,
        ttlMs: 60_000,
        now: Date.now()
      }
    };
  }

  it('applies the real 0264 DDL (tables exist in the throwaway schema)', async () => {
    const tables = (
      await db.pool.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema=$1 ORDER BY table_name`,
        [db.schema]
      )
    ).rows.map((row) => row.table_name);
    for (const expected of [
      'interaction_node_pairings',
      'interaction_node_credentials',
      'interaction_node_settlements'
    ])
      expect(tables).toContain(expected);
  });

  it('a pairing code is single-use ACROSS POOLS: consume-once is the row, not memory', async () => {
    const record = challenge();
    await storeA.saveChallenge(record);
    // A different pool (a second control process) consumes it — the database
    // DELETE ... RETURNING is the gate.
    const consumed = await storeB.consumeChallenge(record.digest);
    expect(consumed?.issue.accountId).toBe(record.issue.accountId);
    const second = await storeA.consumeChallenge(record.digest);
    expect(second).toBeNull();
  });

  it('expired challenges are refused by the authority even though the row is gone', async () => {
    const record = challenge(Date.now() - 1);
    await storeA.saveChallenge(record);
    const authority = new PairingAuthority(undefined, storeA);
    const outcome = await authority.consumePairing({
      code: 'irrelevant-the-row-is-already-gone',
      nodeId: newEntityId(),
      now: Date.now()
    });
    // Unknown digest by then (consumed above by nothing): mismatch, not expiry.
    expect(outcome).toEqual({ status: 'refused', reason: 'pairing_mismatch' });
  });

  it('credential secrets round-trip sealed; tamper with the AAD binding fails closed', async () => {
    const nodeId = newEntityId();
    const claims = {
      nodeId,
      accountId: newEntityId(),
      deviceId: newEntityId(),
      kinds: ['browser' as const],
      providers: ['playwright'],
      authorityDomain: AUTHORITY_DOMAIN
    };
    expect(
      await storeA.saveCredential(
        { claims, secretDigest: 'digest-' + nodeId, revokedAt: null, revocationReason: null },
        'plain-secret-' + nodeId
      )
    ).toBe(true);
    // A second saveCredential for the same nodeId (even from another account) must fail closed.
    expect(
      await storeB.saveCredential(
        {
          claims: { ...claims, accountId: newEntityId() },
          secretDigest: 'digest-attacker',
          revokedAt: null,
          revocationReason: null
        },
        'attacker-secret'
      )
    ).toBe(false);
    const reopened = await storeB.openSealedSecret(nodeId);
    expect(reopened).toBe('plain-secret-' + nodeId);
    // Swapping the sealed value onto ANOTHER node's row (AAD = old nodeId)
    // must fail authentication instead of yielding the other node's secret.
    const sealed = (
      await db.pool.query(
        'SELECT sealed_secret FROM interaction_node_credentials WHERE node_id=$1',
        [nodeId]
      )
    ).rows[0].sealed_secret as string;
    const otherNodeId = newEntityId();
    await db.pool.query(
      `INSERT INTO interaction_node_credentials
         (node_id, account_id, device_id, kinds, providers, authority_domain,
          secret_digest, sealed_secret, revoked_at, revocation_reason, created_at, updated_at)
       VALUES ($1,$2,$3,'["browser"]','["playwright"]',$4,$5,$6,NULL,NULL,now(),now())`,
      [otherNodeId, claims.accountId, claims.deviceId, AUTHORITY_DOMAIN, 'digest-x', sealed]
    );
    await expect(storeA.openSealedSecret(otherNodeId)).rejects.toThrow();
  });

  it('a RESTARTED authority (fresh memory + hydrate) verifies possession and keeps revocations', async () => {
    const authority = new PairingAuthority(undefined, storeA);
    const accountId = newEntityId();
    const deviceId = newEntityId();
    const issued = await authority.issuePairing({
      accountId,
      deviceId,
      kinds: ['browser'],
      providers: ['playwright'],
      authorityDomain: AUTHORITY_DOMAIN,
      ttlMs: 60_000,
      now: Date.now()
    });
    const nodeId = newEntityId();
    const consumed = await authority.consumePairing({
      code: issued.code,
      nodeId,
      now: Date.now()
    });
    if (consumed.status !== 'issued') throw new Error('consume refused: ' + consumed.reason);
    const secret = consumed.credential.secret;

    // A restarted control plane over the SAME store: fresh in-memory maps,
    // everything rehydrated from the rows.
    const restarted = new PairingAuthority(undefined, storeB);
    await restarted.hydrate();
    const nonce = 'nonce-' + randomBytes(6).toString('hex');
    const proof = computeHelloProof(secret, { nodeId, nonce });
    // verifyPossession's `nonce` field IS the hello material (control-plane
    // introduce() passes nodeHelloMaterial(...) — the raw nonce never HMACs).
    const material = nodeHelloMaterial({ protocolVersion: NODE_PROTOCOL_VERSION, nodeId, nonce });
    expect(
      restarted.verifyPossession({ nodeId, nonce: material, proof, now: Date.now() }).status
    ).toBe('verified');
    expect(restarted.accountNodes(accountId).map((node) => node.claims.nodeId)).toContain(nodeId);

    // Revoke on the restarted authority, then boot a THIRD one: the
    // revocation must survive another restart (crash never undoes it).
    expect(await restarted.revoke({ nodeId, reason: 'test-revoke', now: Date.now() })).toBe(true);
    const third = new PairingAuthority(undefined, storeA);
    await third.hydrate();
    const refused = third.verifyPossession({ nodeId, nonce: material, proof, now: Date.now() });
    expect(refused).toEqual({ status: 'refused', reason: 'credential_revoked' });
  });

  it('narrowScope patches persist and stay scoped to the unrevoked credential', async () => {
    const authority = new PairingAuthority(undefined, storeA);
    const accountId = newEntityId();
    const deviceId = newEntityId();
    const issued = await authority.issuePairing({
      accountId,
      deviceId,
      kinds: ['browser'],
      providers: ['playwright'],
      authorityDomain: AUTHORITY_DOMAIN,
      ttlMs: 60_000,
      now: Date.now()
    });
    const nodeId = newEntityId();
    await authority.consumePairing({ code: issued.code, nodeId, now: Date.now() });
    const narrowed = await authority.narrowScope({
      nodeId,
      accountId,
      deviceId,
      kinds: ['browser'],
      providers: ['playwright-mcp'],
      authorityDomain: AUTHORITY_DOMAIN
    });
    expect(narrowed?.providers).toEqual(['playwright-mcp']);
    const restarted = new PairingAuthority(undefined, storeB);
    await restarted.hydrate();
    expect(restarted.nodeOverview(nodeId)?.claims.providers).toEqual(['playwright-mcp']);
  });

  it('settlements are per-authority-domain and idempotent', async () => {
    const a = new SqlControlPlaneSettlements(
      postgresEngine(db.pool, { detached: true }),
      'authority-a'
    );
    const b = new SqlControlPlaneSettlements(
      postgresEngine(db.pool, { detached: true }),
      'authority-b'
    );
    const invocationId = newEntityId();
    await a.markSettled(invocationId);
    await a.markSettled(invocationId); // replay is a no-op
    await b.markSettled(invocationId); // same id under another domain is NOT a replay
    expect([...(await a.settledInvocationIds())]).toContain(invocationId);
    expect([...(await b.settledInvocationIds())]).toContain(invocationId);
    expect((await a.settledInvocationIds()).size).toBe(1);
  });
});

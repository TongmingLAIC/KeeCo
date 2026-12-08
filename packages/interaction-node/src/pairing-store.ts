import { newEntityId } from '@keeco/ids';
import type { NodeCredentialClaims } from '@keeco/interaction-contracts';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';
import type { PairingStore, PairingChallengeRecord, StoredCredentialRecord } from './handshake.js';
import type { ControlPlaneSettlements } from './control-plane.js';

/**
 * The plaintext credential secret never touches a row: the store persists
 * only what `seal` returns, bound to the node id, so a swapped or edited row
 * fails authentication instead of yielding another node's secret.
 */
export interface PairingSeal {
  seal(nodeId: string, secret: string): string;
  /** May throw on tamper; callers treat the secret as unreadable. */
  open(nodeId: string, sealed: string): string;
}

const instantOrNull = (ms: number | null | undefined): string | null =>
  ms === undefined || ms === null ? null : new Date(ms).toISOString();

function credentialOf(row: Record<string, EngineValue>): StoredCredentialRecord {
  return {
    claims: {
      nodeId: String(row['node_id']),
      accountId: String(row['account_id']),
      deviceId: String(row['device_id']),
      kinds: JSON.parse(String(row['kinds'])) as NodeCredentialClaims['kinds'],
      providers: JSON.parse(String(row['providers'])) as NodeCredentialClaims['providers'],
      authorityDomain: String(row['authority_domain'])
    },
    secretDigest: String(row['secret_digest']),
    revokedAt: row['revoked_at'] === null ? null : Date.parse(String(row['revoked_at'])),
    revocationReason: row['revocation_reason'] === null ? null : String(row['revocation_reason'])
  };
}

/** Durable pairing codes and node credentials. */
export class SqlPairingStore implements PairingStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly sealFns: PairingSeal
  ) {}

  async saveChallenge(record: PairingChallengeRecord): Promise<void> {
    await this.engine.query(
      `INSERT INTO interaction_node_pairings
         (id, code_digest, account_id, device_id, kinds, providers, authority_domain, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'pairing_' + newEntityId(),
        record.digest,
        record.issue.accountId,
        record.issue.deviceId,
        JSON.stringify(record.issue.kinds),
        JSON.stringify(record.issue.providers),
        record.issue.authorityDomain,
        new Date(record.expiresMs).toISOString(),
        new Date().toISOString()
      ]
    );
  }

  /** The DELETE is the single-use gate: two racing consumes never both win. */
  async consumeChallenge(digest: string): Promise<PairingChallengeRecord | null> {
    const row = (
      await this.engine.query(
        'DELETE FROM interaction_node_pairings WHERE code_digest = ? RETURNING *',
        [digest]
      )
    ).rows[0];
    if (row === undefined) return null;
    return {
      digest: String(row['code_digest']),
      expiresMs: Date.parse(String(row['expires_at'])),
      issue: {
        accountId: String(row['account_id']),
        deviceId: String(row['device_id']),
        kinds: JSON.parse(String(row['kinds'])) as PairingChallengeRecord['issue']['kinds'],
        providers: JSON.parse(
          String(row['providers'])
        ) as PairingChallengeRecord['issue']['providers'],
        authorityDomain: String(row['authority_domain']),
        // The TTL was folded into expires_at at issue; consuming compares only expiresMs.
        ttlMs: 0,
        now: Date.parse(String(row['created_at']))
      }
    };
  }

  async saveCredential(record: StoredCredentialRecord, secret: string): Promise<void> {
    const claims = record.claims;
    const now = new Date().toISOString();
    await this.engine.query(
      `INSERT INTO interaction_node_credentials
         (node_id, account_id, device_id, kinds, providers, authority_domain,
          secret_digest, sealed_secret, revoked_at, revocation_reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (node_id) DO UPDATE SET
         account_id = excluded.account_id,
         device_id = excluded.device_id,
         kinds = excluded.kinds,
         providers = excluded.providers,
         authority_domain = excluded.authority_domain,
         secret_digest = excluded.secret_digest,
         sealed_secret = excluded.sealed_secret,
         revoked_at = excluded.revoked_at,
         revocation_reason = excluded.revocation_reason,
         updated_at = excluded.updated_at`,
      [
        claims.nodeId,
        claims.accountId,
        claims.deviceId,
        JSON.stringify(claims.kinds),
        JSON.stringify(claims.providers),
        claims.authorityDomain,
        record.secretDigest,
        this.sealFns.seal(claims.nodeId, secret),
        instantOrNull(record.revokedAt),
        record.revocationReason,
        now,
        now
      ]
    );
  }

  async getCredential(nodeId: string): Promise<StoredCredentialRecord | null> {
    const row = (
      await this.engine.query('SELECT * FROM interaction_node_credentials WHERE node_id = ?', [
        nodeId
      ])
    ).rows[0];
    return row === undefined ? null : credentialOf(row);
  }

  async updateCredential(
    nodeId: string,
    patch: {
      claims?: NodeCredentialClaims;
      revokedAt?: number | null;
      revocationReason?: string | null;
    }
  ): Promise<boolean> {
    const claims = patch.claims;
    const { changes } = await this.engine.query(
      `UPDATE interaction_node_credentials SET
         account_id = COALESCE(?, account_id),
         device_id = COALESCE(?, device_id),
         kinds = COALESCE(?, kinds),
         providers = COALESCE(?, providers),
         authority_domain = COALESCE(?, authority_domain),
         revoked_at = COALESCE(?, revoked_at),
         revocation_reason = COALESCE(?, revocation_reason),
         updated_at = ?
       WHERE node_id = ?`,
      [
        claims?.accountId ?? null,
        claims?.deviceId ?? null,
        claims === undefined ? null : JSON.stringify(claims.kinds),
        claims === undefined ? null : JSON.stringify(claims.providers),
        claims?.authorityDomain ?? null,
        instantOrNull(patch.revokedAt),
        patch.revocationReason ?? null,
        new Date().toISOString(),
        nodeId
      ]
    );
    return changes === 1;
  }

  async listCredentialsByAccount(accountId: string): Promise<StoredCredentialRecord[]> {
    const { rows } = await this.engine.query(
      'SELECT * FROM interaction_node_credentials WHERE account_id = ? ORDER BY created_at, node_id',
      [accountId]
    );
    return rows.map(credentialOf);
  }

  async listCredentials(): Promise<StoredCredentialRecord[]> {
    const { rows } = await this.engine.query(
      'SELECT * FROM interaction_node_credentials ORDER BY created_at, node_id'
    );
    return rows.map(credentialOf);
  }

  async openSealedSecret(nodeId: string): Promise<string | null> {
    const sealed = (
      await this.engine.query(
        'SELECT sealed_secret FROM interaction_node_credentials WHERE node_id = ?',
        [nodeId]
      )
    ).rows[0]?.['sealed_secret'];
    if (typeof sealed !== 'string') return null;
    return this.sealFns.open(nodeId, sealed);
  }
}

/**
 * The invocations this control plane already holds settled receipts for, so a
 * reconnecting node's resent settlements are checked against durable state.
 */
export class SqlControlPlaneSettlements implements ControlPlaneSettlements {
  constructor(
    private readonly engine: StorageEngine,
    private readonly authorityDomain: string
  ) {}

  async markSettled(invocationId: string): Promise<void> {
    await this.engine.query(
      `INSERT INTO interaction_node_settlements (authority_domain, invocation_id, settled_at)
       VALUES (?, ?, ?)
       ON CONFLICT (authority_domain, invocation_id) DO NOTHING`,
      [this.authorityDomain, invocationId, new Date().toISOString()]
    );
  }

  async settledInvocationIds(): Promise<ReadonlySet<string>> {
    const { rows } = await this.engine.query(
      'SELECT invocation_id FROM interaction_node_settlements WHERE authority_domain = ?',
      [this.authorityDomain]
    );
    return new Set(rows.map((row) => String(row['invocation_id'])));
  }
}

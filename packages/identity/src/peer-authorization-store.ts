import {
  PeerTaskLimitsSchema,
  PeerSessionScopeSchema,
  readStoredPeerSessionScope,
  PeerSyncScopeSchema,
  PeerHandoffScopeSchema
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { PeerTrustError, type PeerCertificate, type PeerGrant } from './peer-trust.js';
import { checkpointObservedExpiries, isExpiredTimestamp, trustFloorBump } from './trust-clock.js';
import { isCompareAndSwapFailed, type PeerTrustStore } from './peer-trust-store.js';

/** Device-resource authorization extension in the identity owner, not in the connection plugin. */
export class PeerAuthorizationStore {
  constructor(private readonly trust: PeerTrustStore) {}

  private mapGrantRow(r: Record<string, unknown>): PeerGrant {
    const stored =
      String(r.scope_json) === '{}'
        ? {}
        : ['task.execute', 'resource.sync', 'resource.handoff', 'session.access'].includes(
              String(r.action)
            )
          ? (JSON.parse(String(r.scope_json)) as Pick<
              PeerGrant,
              'execution' | 'sync' | 'handoff' | 'session'
            >)
          : { scope: JSON.parse(String(r.scope_json)) as NonNullable<PeerGrant['scope']> };
    if ('session' in stored && stored.session)
      stored.session = readStoredPeerSessionScope(stored.session);
    return {
      id: String(r.id),
      pairingId: String(r.pairing_id),
      resourceId: String(r.resource_id),
      action: r.action as PeerGrant['action'],
      purpose: String(r.purpose),
      expiresAt: String(r.expires_at),
      revision: Number(r.revision),
      revoked: r.revoked_at !== null,
      ...stored
    };
  }

  /** Reads one grant by id; unlike `grants()` this is not limited to the newest rows. */
  async grantById(pairingId: string, grantId: string): Promise<PeerGrant | null> {
    const row = (
      await this.trust.engine.query(
        'SELECT * FROM identity_peer_grants WHERE id=? AND pairing_id=?',
        [grantId, pairingId]
      )
    ).rows[0];
    return row ? this.mapGrantRow(row) : null;
  }

  async grants(pairingId: string): Promise<PeerGrant[]> {
    return (
      await this.trust.engine.query(
        'SELECT * FROM identity_peer_grants WHERE pairing_id=? ORDER BY created_at DESC LIMIT 100',
        [pairingId]
      )
    ).rows.map((r) => this.mapGrantRow(r));
  }

  async approve(
    token: string,
    input: {
      pairingId: string;
      resourceId: string;
      action: PeerGrant['action'];
      scope?: PeerGrant['scope'];
      execution?: PeerGrant['execution'];
      sync?: PeerGrant['sync'];
      handoff?: PeerGrant['handoff'];
      session?: PeerGrant['session'];
      purpose: string;
      ttlSeconds: number;
    },
    validateResource?: () => Promise<void>
  ): Promise<PeerGrant> {
    if (input.action === 'session.access') {
      if (
        input.scope ||
        input.sync ||
        input.handoff ||
        input.execution ||
        !PeerSessionScopeSchema.safeParse(input.session).success ||
        !validateResource
      )
        throw new PeerTrustError('peer_grant_scope_invalid', 400);
      await validateResource();
    } else if (input.session) throw new PeerTrustError('peer_grant_scope_invalid', 400);
    if (input.action === 'resource.handoff') {
      if (
        input.scope ||
        input.sync ||
        input.execution ||
        !PeerHandoffScopeSchema.safeParse(input.handoff).success ||
        !validateResource
      )
        throw new PeerTrustError('peer_grant_scope_invalid', 400);
      await validateResource();
    } else if (input.handoff) throw new PeerTrustError('peer_grant_scope_invalid', 400);
    if (input.action === 'resource.sync') {
      if (
        input.scope ||
        input.execution ||
        !PeerSyncScopeSchema.safeParse(input.sync).success ||
        !validateResource
      )
        throw new PeerTrustError('peer_grant_scope_invalid', 400);
      await validateResource();
    } else if (input.sync) throw new PeerTrustError('peer_grant_scope_invalid', 400);
    if (input.action === 'task.execute') {
      if (input.scope || !PeerTaskLimitsSchema.safeParse(input.execution).success)
        throw new PeerTrustError('peer_grant_scope_invalid', 400);
    } else if (input.execution) throw new PeerTrustError('peer_grant_scope_invalid', 400);
    if (input.action === 'project.files.read') {
      if (!input.scope || !validateResource)
        throw new PeerTrustError('peer_grant_scope_invalid', 400);
      await validateResource();
    } else if (input.scope) throw new PeerTrustError('peer_grant_scope_invalid', 400);
    return this.trust.engine.coordinate('identity-peer-grants', () =>
      this.approveOnce(token, input)
    );
  }

  private async approveOnce(
    token: string,
    input: {
      pairingId: string;
      resourceId: string;
      action: PeerGrant['action'];
      scope?: PeerGrant['scope'];
      execution?: PeerGrant['execution'];
      sync?: PeerGrant['sync'];
      handoff?: PeerGrant['handoff'];
      session?: PeerGrant['session'];
      purpose: string;
      ttlSeconds: number;
    }
  ): Promise<PeerGrant> {
    const proof = await this.trust.session(token);
    const pair = await this.trust.owned(token, input.pairingId);
    // Device audience plus an explicitly validated project-directory scope. No wildcard or write action.
    if (
      pair.state !== 'paired' ||
      input.resourceId !== pair.localDeviceId ||
      ![
        'device.status.read',
        'agent-groups.read',
        'project.files.read',
        'task.execute',
        'resource.sync',
        'resource.handoff',
        'session.access'
      ].includes(input.action) ||
      !input.purpose.trim() ||
      input.purpose.length > 120 ||
      !Number.isInteger(input.ttlSeconds) ||
      input.ttlSeconds < 60 ||
      input.ttlSeconds > 86400
    ) {
      throw new PeerTrustError('peer_grant_scope_invalid', 400);
    }
    const scope = JSON.stringify(
      input.session
        ? { session: input.session }
        : input.handoff
          ? { handoff: input.handoff }
          : input.sync
            ? { sync: input.sync }
            : input.execution
              ? { execution: input.execution }
              : (input.scope ?? {})
    );
    const now = await this.trust.time();
    const id = newEntityId();
    const existing = (
      await this.trust.engine.query(
        'SELECT * FROM identity_peer_grants WHERE pairing_id=? AND resource_id=? AND action=? AND scope_json=? AND revoked_at IS NULL',
        [pair.id, input.resourceId, input.action, scope]
      )
    ).rows[0];
    if (existing && String(existing.expires_at) > now) {
      if (
        existing.purpose !== input.purpose.trim() ||
        Date.parse(String(existing.expires_at)) - Date.parse(String(existing.created_at)) !==
          input.ttlSeconds * 1000
      )
        throw new PeerTrustError('peer_grant_exists', 409);
      return this.mapGrantRow(existing);
    }
    const expiresAt = new Date(Date.parse(now) + input.ttlSeconds * 1000).toISOString();
    await this.trust.engine.transaction([
      proof.guard,
      {
        sql: "SELECT id FROM identity_peer_pairings WHERE id=? AND local_device_id=? AND state='paired'",
        params: [pair.id, pair.localDeviceId],
        expectRows: 1
      },
      trustFloorBump(now),
      {
        sql: 'UPDATE identity_peer_grants SET revoked_at=?,revision=revision+1 WHERE pairing_id=? AND resource_id=? AND action=? AND scope_json=? AND revoked_at IS NULL AND expires_at<=?',
        params: [now, pair.id, input.resourceId, input.action, scope, now]
      },
      {
        sql: 'INSERT INTO identity_peer_grants(id,pairing_id,resource_id,action,purpose,expires_at,revision,created_at,scope_json) VALUES(?,?,?,?,?,?,1,?,?)',
        params: [
          id,
          pair.id,
          pair.localDeviceId,
          input.action,
          input.purpose.trim(),
          expiresAt,
          now,
          scope
        ]
      }
    ]);
    return {
      id,
      pairingId: pair.id,
      resourceId: pair.localDeviceId,
      action: input.action,
      purpose: input.purpose.trim(),
      expiresAt,
      revision: 1,
      revoked: false,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.execution ? { execution: input.execution } : {}),
      ...(input.sync ? { sync: input.sync } : {}),
      ...(input.handoff ? { handoff: input.handoff } : {}),
      ...(input.session ? { session: input.session } : {})
    };
  }

  /** Revalidate trusted original-input evidence at each local execution point. */
  async permitsSession(binding: {
    pairingId: string;
    grantId: string;
    revision: number;
    deviceId: string;
    sessionId: string;
  }): Promise<boolean> {
    try {
      const pair = await this.trust.pair(binding.pairingId);
      if (pair.state !== 'paired' || pair.peerDeviceId !== binding.deviceId) return false;
      if (binding.grantId === pair.id)
        return Boolean(
          binding.revision === 1 &&
          pair.acknowledged &&
          !pair.revocationPending &&
          pair.useOwnerSessions
        );
      const grant = await this.grantById(pair.id, binding.grantId);
      if (
        !grant ||
        grant.revoked ||
        grant.revision !== binding.revision ||
        grant.action !== 'session.access' ||
        !grant.session?.sessionIds.includes(binding.sessionId) ||
        !grant.session.actions.includes('input.submit')
      )
        return false;
      const trustTime = await this.trust.trustTime();
      if (isExpiredTimestamp(grant.expiresAt, trustTime.effective)) {
        await checkpointObservedExpiries(this.trust.engine, trustTime, [grant.expiresAt]);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  async revoke(token: string, pairingId: string, grantId: string) {
    const proof = await this.trust.session(token);
    await this.trust.owned(token, pairingId);
    const now = await this.trust.time();
    await this.trust.engine.transaction([
      proof.guard,
      trustFloorBump(now),
      {
        sql: 'UPDATE identity_peer_grants SET revoked_at=COALESCE(revoked_at,?),revision=revision+1 WHERE id=? AND pairing_id=? RETURNING id',
        params: [now, grantId, pairingId],
        expectRows: 1
      }
    ]);
  }

  async visible(localDeviceId: string, peer: PeerCertificate, pairingId: string) {
    await this.trust.proof(localDeviceId, peer, pairingId);
    const trustTime = await this.trust.trustTime();
    const maxExpired = (
      await this.trust.engine.query(
        'SELECT MAX(expires_at) AS max_expires_at FROM identity_peer_grants WHERE pairing_id=? AND revoked_at IS NULL AND expires_at<=?',
        [pairingId, trustTime.effective]
      )
    ).rows[0]?.max_expires_at;
    if (typeof maxExpired === 'string') {
      await checkpointObservedExpiries(this.trust.engine, trustTime, [maxExpired]);
    }
    return (
      await this.trust.engine.query(
        'SELECT * FROM identity_peer_grants WHERE pairing_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 100',
        [pairingId, trustTime.effective]
      )
    ).rows.map((r) => this.mapGrantRow(r));
  }

  async issue(localDeviceId: string, peer: PeerCertificate, pairingId: string, grantId: string) {
    await this.trust.proof(localDeviceId, peer, pairingId);
    const trustTime = await this.trust.trustTime();
    const grant = await this.grantById(pairingId, grantId);
    if (!grant || grant.revoked) throw new PeerTrustError('peer_grant_unavailable');
    if (isExpiredTimestamp(grant.expiresAt, trustTime.effective)) {
      await checkpointObservedExpiries(this.trust.engine, trustTime, [grant.expiresAt]);
      throw new PeerTrustError('peer_grant_unavailable');
    }
    const now = trustTime.effective;
    const expiresAt = new Date(
      Math.min(Date.parse(grant.expiresAt), Date.parse(now) + 5 * 60_000)
    ).toISOString();
    const token = this.trust.crypto.randomUrlSafeToken();
    await this.trust.engine.coordinate('identity-peer-credentials', async () => {
      await this.trust.engine
        .transaction([
          trustFloorBump(now),
          { sql: 'DELETE FROM identity_peer_use_credentials WHERE expires_at<=?', params: [now] },
          {
            sql: 'SELECT 1 WHERE (SELECT COUNT(*) FROM identity_peer_use_credentials WHERE grant_id=?)<128',
            params: [grantId],
            expectRows: 1
          },
          {
            sql: `INSERT INTO identity_peer_use_credentials(id,grant_id,token_hash,fingerprint,grant_revision,expires_at)
          SELECT ?,g.id,?,?,g.revision,? FROM identity_peer_grants g JOIN identity_peer_pairings p ON p.id=g.pairing_id
          WHERE g.id=? AND p.id=? AND p.local_device_id=? AND p.peer_fingerprint=? AND p.state='paired'
          AND g.revoked_at IS NULL AND g.expires_at>? AND g.revision=? RETURNING id`,
            params: [
              newEntityId(),
              this.trust.crypto.sha256Hex(token),
              peer.fingerprint,
              expiresAt,
              grantId,
              pairingId,
              localDeviceId,
              peer.fingerprint,
              now,
              grant.revision
            ],
            expectRows: 1
          }
        ])
        .catch(async (error: unknown) => {
          if (isCompareAndSwapFailed(error))
            await checkpointObservedExpiries(this.trust.engine, trustTime, [grant.expiresAt]);
          throw error;
        });
    });
    return {
      version: 1 as const,
      token,
      expiresAt,
      lifetimeMs: Date.parse(expiresAt) - Date.parse(now),
      grantId,
      resourceId: grant.resourceId,
      action: grant.action
    };
  }

  async authorize(
    localDeviceId: string,
    peer: PeerCertificate,
    token: string,
    resourceId: string,
    action: string
  ): Promise<PeerGrant> {
    await this.trust.key(localDeviceId);
    const now = await this.trust.time();
    const rows = (
      await this.trust.engine.query(
        `SELECT g.id,g.pairing_id FROM identity_peer_use_credentials c
      JOIN identity_peer_grants g ON g.id=c.grant_id AND g.revision=c.grant_revision
      JOIN identity_peer_pairings p ON p.id=g.pairing_id
      WHERE c.token_hash=? AND c.fingerprint=? AND c.expires_at>?
      AND g.revoked_at IS NULL AND g.expires_at>? AND g.resource_id=? AND g.action=?
      AND p.local_device_id=? AND p.peer_device_id=? AND p.peer_fingerprint=? AND p.state='paired'`,
        [
          this.trust.crypto.sha256Hex(token),
          peer.fingerprint,
          now,
          now,
          resourceId,
          action,
          localDeviceId,
          peer.deviceId,
          peer.fingerprint
        ]
      )
    ).rows;
    await this.trust.engine.transaction([
      trustFloorBump(now),
      {
        sql: `INSERT INTO identity_audit_log(actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
      VALUES('device',?,'peer.resource.access','peer_device',?,?,?)`,
        params: [
          peer.deviceId,
          resourceId,
          JSON.stringify({ action, allowed: rows.length === 1, grantId: rows[0]?.id ?? null }),
          now
        ]
      }
    ]);
    if (rows.length !== 1) throw new PeerTrustError('peer_resource_denied');
    const grant = await this.grantById(String(rows[0]!.pairing_id), String(rows[0]!.id));
    if (!grant || grant.revoked) throw new PeerTrustError('peer_resource_denied');
    const postAuditTime = await this.trust.trustTime();
    if (isExpiredTimestamp(grant.expiresAt, postAuditTime.effective)) {
      await checkpointObservedExpiries(this.trust.engine, postAuditTime, [grant.expiresAt]);
      throw new PeerTrustError('peer_resource_denied');
    }
    return grant;
  }
}

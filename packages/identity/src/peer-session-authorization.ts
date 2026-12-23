import { PeerSessionScopeSchema, readStoredPeerSessionScope } from '@keeco/contracts';
import { isEntityId, newEntityId } from '@keeco/ids';
import {
  StorageEngineError,
  type EngineValue,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import type { AccountAuthentication } from './account-authentication.js';
import { holdSessionAccount, readSessionAccount } from './identity-store.js';
import { PeerTrustError, type PeerGrant } from './peer-trust.js';
import type { DeviceResourceAuthentication } from './resource-authentication.js';
import { effectiveTrustNow, trustFloorBump } from './trust-clock.js';

export interface CloudPeerSessionBinding {
  pairingId: string;
  grantId: string;
  revision: number;
  deviceId: string;
  sessionId: string;
  instanceId: string;
  accountId: string;
  credentialGeneration: number;
  authorization?: 'account-device';
}

type Row = Record<string, EngineValue>;
type Reader = Pick<StorageTransaction, 'query'>;
type SessionAction = NonNullable<PeerGrant['session']>['actions'][number];

const iso = (value: EngineValue | undefined) => new Date(String(value)).toISOString();

const view = (row: Row): PeerGrant => ({
  id: String(row['id']),
  pairingId: String(row['pairing_id']),
  resourceId: String(row['resource_id']),
  action: 'session.access',
  session: readStoredPeerSessionScope(
    (JSON.parse(String(row['scope_json'])) as { session: unknown }).session
  ),
  purpose: String(row['purpose']),
  expiresAt: iso(row['expires_at']),
  revision: Number(row['revision']),
  revoked: row['revoked_at'] !== null
});

/**
 * Every in-flight remote operation on a pairing and every revocation of its
 * grants hold this key, so a revocation returns only after the operations
 * authorized before it have finished.
 */
const pairingKey = (pairingId: string) => `peer-grant/${pairingId}`;

/** The live device credential behind a device-resource proof. */
async function readDeviceAccount(
  db: Reader,
  proof: DeviceResourceAuthentication,
  at: string
): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT a.id FROM identity_accounts a
     JOIN identity_login_devices d ON d.account_id=a.id
     JOIN identity_device_credential_generations g ON g.device_id=d.id
     WHERE a.id=? AND a.status='active' AND a.authentication_mode='account'
       AND d.id=? AND d.blocked_at IS NULL AND g.generation=? AND g.retired_at IS NULL
       AND g.issued_via LIKE 'pairing:%' AND (g.expires_at IS NULL OR g.expires_at>?)`,
    [proof.accountId, proof.deviceId, proof.generation, at]
  );
  return rows.length > 0;
}

/** The confirmed device-connect invitation linking `deviceId` to the account. */
async function readPairing(
  db: Reader,
  accountId: string,
  deviceId: string,
  generation: number | null,
  at: string
): Promise<string> {
  const { rows } = await db.query(
    `SELECT i.id FROM identity_pairing_invitations i
     JOIN identity_login_devices d ON d.id=i.consumed_device_id AND d.account_id=i.account_id
     JOIN identity_accounts a ON a.id=i.account_id AND a.status='active'
     WHERE i.account_id=? AND i.consumed_device_id=? AND i.purpose='device-connect'
     AND i.revoked_at IS NULL AND d.blocked_at IS NULL
     AND EXISTS(SELECT 1 FROM identity_device_credential_generations g WHERE g.device_id=d.id
       AND g.issued_via='pairing:'||i.id AND g.retired_at IS NULL
       AND (CAST(? AS TEXT) IS NULL OR g.generation=?)
       AND (g.expires_at IS NULL OR g.expires_at>?))`,
    [accountId, deviceId, generation, generation, at]
  );
  if (rows.length !== 1) throw new PeerTrustError('peer_not_authorized');
  return String(rows[0]!['id']);
}

/** The rows that authorize a remote operation, each still live at `at`. */
function heldDeviceRows(
  binding: Pick<
    CloudPeerSessionBinding,
    'accountId' | 'deviceId' | 'credentialGeneration' | 'pairingId'
  >,
  at: string
): GuardStatement[] {
  return [
    {
      sql: "SELECT id FROM identity_accounts WHERE id=? AND status='active' AND authentication_mode='account'",
      params: [binding.accountId],
      expectRows: 1
    },
    {
      sql: 'SELECT id FROM identity_login_devices WHERE id=? AND account_id=? AND blocked_at IS NULL',
      params: [binding.deviceId, binding.accountId],
      expectRows: 1
    },
    {
      sql: `SELECT generation FROM identity_device_credential_generations WHERE device_id=? AND generation=?
       AND issued_via=? AND retired_at IS NULL AND (expires_at IS NULL OR expires_at>?)`,
      params: [binding.deviceId, binding.credentialGeneration, 'pairing:' + binding.pairingId, at],
      expectRows: 1
    },
    {
      sql: `SELECT id FROM identity_pairing_invitations WHERE id=? AND account_id=? AND consumed_device_id=?
       AND purpose='device-connect' AND revoked_at IS NULL`,
      params: [binding.pairingId, binding.accountId, binding.deviceId],
      expectRows: 1
    }
  ];
}

function heldRows(binding: CloudPeerSessionBinding, at: string): GuardStatement[] {
  const rows = heldDeviceRows(binding, at);
  if (binding.authorization !== 'account-device')
    rows.push({
      sql: `SELECT id FROM identity_device_session_grants WHERE id=? AND account_id=? AND device_id=?
       AND pairing_id=? AND resource_id=? AND revision=? AND revoked_at IS NULL AND expires_at>?`,
      params: [
        binding.grantId,
        binding.accountId,
        binding.deviceId,
        binding.pairingId,
        binding.instanceId,
        binding.revision,
        at
      ],
      expectRows: 1
    });
  return rows;
}

const creationOwner = `SELECT u.id,u.tenant_id FROM identity_accounts a
 JOIN identity_account_memberships m ON m.account_id=a.id AND m.user_id=a.owner_user_id AND m.status='linked'
 JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
 WHERE a.id=? AND a.status='active' AND a.authentication_mode='account'
 AND (u.tenant_id='' OR EXISTS(SELECT 1 FROM identity_tenants t
       WHERE t.id=u.tenant_id AND t.status='active' AND NOT t.sso_required))`;

/** Peer session grants of an account's devices to this system instance. A node
 * never stands in for an account; device-resource proof only identifies the pairing. */
export class CloudPeerSessionAuthorization {
  /**
   * `engine.coordinate` and `engine.holdRows` span a whole remote operation, so
   * the host supplies an engine that needs no open transaction for either.
   */
  constructor(
    private readonly engine: StorageEngine,
    private readonly now: () => Date = () => new Date()
  ) {}

  private async trustTime(): Promise<string> {
    return (await effectiveTrustNow(this.engine, this.now)).effective;
  }

  private async instance(db: Reader): Promise<string> {
    await db.query(
      "INSERT INTO identity_system_instances(id,slot) VALUES(?,'local') ON CONFLICT(slot) DO NOTHING",
      [newEntityId()]
    );
    return String(
      (await db.query("SELECT id FROM identity_system_instances WHERE slot='local'")).rows[0]!['id']
    );
  }

  async approve(
    proof: AccountAuthentication,
    input: {
      deviceId: string;
      session: NonNullable<PeerGrant['session']>;
      purpose: string;
      ttlSeconds: number;
    },
    validateResource: (sessionIds: string[], actions: SessionAction[]) => Promise<void>
  ) {
    const scope = PeerSessionScopeSchema.safeParse(input.session);
    if (
      !isEntityId(input.deviceId) ||
      !scope.success ||
      !input.purpose.trim() ||
      input.purpose.length > 120 ||
      !Number.isInteger(input.ttlSeconds) ||
      input.ttlSeconds < 60 ||
      input.ttlSeconds > 86400
    )
      throw new PeerTrustError('peer_grant_scope_invalid', 400);
    if (!(await readSessionAccount(this.engine, proof, this.now().toISOString())))
      throw new PeerTrustError('peer_local_auth_required', 401);
    await validateResource(scope.data.sessionIds, scope.data.actions);
    const pairingId = await readPairing(
      this.engine,
      proof.accountId,
      input.deviceId,
      null,
      await this.trustTime()
    );
    const scopeJson = JSON.stringify({ session: scope.data });
    const purpose = input.purpose.trim();
    return this.engine.coordinate(pairingKey(pairingId), async () => {
      const time = await this.trustTime();
      return this.engine.transact(async (tx) => {
        if (!(await holdSessionAccount(tx, proof, this.now().toISOString(), 'read')))
          throw new PeerTrustError('peer_local_auth_required', 401);
        if ((await readPairing(tx, proof.accountId, input.deviceId, null, time)) !== pairingId)
          throw new PeerTrustError('peer_not_authorized');
        await guardOrDeny(tx, [
          {
            sql: 'SELECT id FROM identity_pairing_invitations WHERE id=? AND revoked_at IS NULL',
            params: [pairingId]
          },
          {
            sql: 'SELECT id FROM identity_login_devices WHERE id=? AND account_id=? AND blocked_at IS NULL',
            params: [input.deviceId, proof.accountId]
          }
        ]);
        const instanceId = await this.instance(tx);
        // Written first so an older writer's row lock and this decision take turns.
        const old = (
          await tx.query(
            `UPDATE identity_device_session_grants SET revision=revision WHERE pairing_id=?
             AND resource_id=? AND account_id=? AND scope_json=? AND revoked_at IS NULL RETURNING *`,
            [pairingId, instanceId, proof.accountId, scopeJson]
          )
        ).rows[0];
        if (old && Date.parse(iso(old['expires_at'])) > Date.parse(time)) {
          if (
            old['purpose'] !== purpose ||
            Date.parse(iso(old['expires_at'])) - Date.parse(iso(old['created_at'])) !==
              input.ttlSeconds * 1000
          )
            throw new PeerTrustError('peer_grant_exists', 409);
          return view(old);
        }
        if (old)
          await tx.query(
            'UPDATE identity_device_session_grants SET revoked_at=?,revision=revision+1 WHERE id=?',
            [time, String(old['id'])]
          );
        const created = (
          await tx.query(
            `INSERT INTO identity_device_session_grants
            (id,pairing_id,resource_id,account_id,device_id,action,scope_json,purpose,expires_at,revision,created_at)
            VALUES(?,?,?,?,?,'session.access',?,?,?,1,?) RETURNING *`,
            [
              newEntityId(),
              pairingId,
              instanceId,
              proof.accountId,
              input.deviceId,
              scopeJson,
              purpose,
              new Date(Date.parse(time) + input.ttlSeconds * 1000).toISOString(),
              time
            ]
          )
        ).rows[0]!;
        await this.audit(tx, proof.accountId, String(created['id']), 'peer.grant.approve', {
          pairingId,
          instanceId,
          scope: scope.data
        });
        const bump = trustFloorBump(time);
        await tx.query(bump.sql, bump.params);
        return view(created);
      });
    });
  }

  async revoke(proof: AccountAuthentication, grantId: string) {
    if (!(await readSessionAccount(this.engine, proof, this.now().toISOString())))
      throw new PeerTrustError('peer_local_auth_required', 401);
    const grant = (
      await this.engine.query(
        'SELECT pairing_id FROM identity_device_session_grants WHERE id=? AND account_id=?',
        [grantId, proof.accountId]
      )
    ).rows[0];
    if (!grant) throw new PeerTrustError('peer_grant_unavailable');
    await this.engine.coordinate(pairingKey(String(grant['pairing_id'])), async () => {
      const time = await this.trustTime();
      await this.engine.transact(async (tx) => {
        if (!(await holdSessionAccount(tx, proof, this.now().toISOString(), 'read')))
          throw new PeerTrustError('peer_local_auth_required', 401);
        const revoked = await tx.query(
          `UPDATE identity_device_session_grants SET revoked_at=COALESCE(revoked_at,?),
          revision=revision+CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END
          WHERE id=? AND account_id=? AND pairing_id=? RETURNING id`,
          [time, grantId, proof.accountId, String(grant['pairing_id'])]
        );
        if (revoked.rows.length !== 1) throw new PeerTrustError('peer_grant_unavailable');
        await this.audit(tx, proof.accountId, grantId, 'peer.grant.revoke', {});
      });
    });
  }

  async owned(proof: AccountAuthentication, deviceId: string) {
    if (!(await readSessionAccount(this.engine, proof, this.now().toISOString())))
      throw new PeerTrustError('peer_local_auth_required', 401);
    const device = await this.engine.query(
      'SELECT 1 AS owned FROM identity_login_devices WHERE id=? AND account_id=?',
      [deviceId, proof.accountId]
    );
    if (!device.rows.length) throw new PeerTrustError('peer_resource_denied');
    return (
      await this.engine.query(
        `SELECT * FROM identity_device_session_grants WHERE account_id=? AND device_id=?
         AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC LIMIT 100`,
        [proof.accountId, deviceId, await this.trustTime()]
      )
    ).rows.map(view);
  }

  async connected(proof: DeviceResourceAuthentication, instanceId: string) {
    const at = await this.trustTime();
    if (!(await readDeviceAccount(this.engine, proof, at)))
      throw new PeerTrustError('peer_not_authorized');
    if (instanceId !== (await this.instance(this.engine)))
      throw new PeerTrustError('peer_resource_denied');
    return readPairing(this.engine, proof.accountId, proof.deviceId, proof.generation, at);
  }

  async sessionCreationOwner(proof: DeviceResourceAuthentication) {
    const { rows } = await this.engine.query(creationOwner, [proof.accountId]);
    if (rows.length !== 1) return null;
    return { tenantId: String(rows[0]!['tenant_id']), userId: String(rows[0]!['id']) };
  }

  async withSessionCreation<T>(
    proof: DeviceResourceAuthentication,
    instanceId: string,
    pairingId: string,
    work: (actor: { tenantId: string; userId: string }) => Promise<T>
  ): Promise<T> {
    if ((await this.connected(proof, instanceId)) !== pairingId)
      throw new PeerTrustError('peer_resource_denied');
    const actor = await this.sessionCreationOwner(proof);
    if (!actor) throw new PeerTrustError('peer_resource_denied');
    const rows = heldDeviceRows(
      { ...proof, credentialGeneration: proof.generation, pairingId },
      await this.trustTime()
    );
    rows.push(
      {
        sql: "SELECT id FROM identity_system_instances WHERE slot='local' AND id=?",
        params: [instanceId],
        expectRows: 1
      },
      {
        sql: 'SELECT id FROM identity_accounts WHERE id=? AND owner_user_id=?',
        params: [proof.accountId, actor.userId],
        expectRows: 1
      },
      {
        sql: "SELECT user_id FROM identity_account_memberships WHERE account_id=? AND user_id=? AND tenant_id=? AND status='linked'",
        params: [proof.accountId, actor.userId, actor.tenantId],
        expectRows: 1
      },
      {
        sql: "SELECT id FROM identity_users WHERE id=? AND tenant_id=? AND status='active'",
        params: [actor.userId, actor.tenantId],
        expectRows: 1
      }
    );
    if (actor.tenantId)
      rows.push({
        sql: "SELECT id FROM identity_tenants WHERE id=? AND status='active' AND NOT sso_required",
        params: [actor.tenantId],
        expectRows: 1
      });
    try {
      return await this.engine.holdRows(
        rows,
        async () => {
          // A queued pairing may expire before its rows are locked.
          if ((await this.connected(proof, instanceId)) !== pairingId)
            throw new PeerTrustError('peer_resource_denied');
          return work(actor);
        },
        pairingKey(pairingId)
      );
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw new PeerTrustError('peer_resource_denied');
      throw error;
    }
  }

  async visible(proof: DeviceResourceAuthentication, instanceId: string) {
    const pairingId = await this.connected(proof, instanceId);
    return (
      await this.engine.query(
        `SELECT * FROM identity_device_session_grants WHERE account_id=? AND device_id=?
         AND pairing_id=? AND resource_id=? AND revoked_at IS NULL AND expires_at>?
         ORDER BY created_at DESC LIMIT 100`,
        [proof.accountId, proof.deviceId, pairingId, instanceId, await this.trustTime()]
      )
    ).rows.map(view);
  }

  async authorize(
    proof: DeviceResourceAuthentication,
    input: {
      targetDeviceId: string;
      pairingId: string;
      grantId: string;
      sessionId: string;
    },
    action: SessionAction
  ) {
    // The confirmed invitation is the authorization reference for account access.
    // Existing links with a distinct grant ID retain that grant's finite scope.
    const connected = input.grantId === input.pairingId;
    let grant: PeerGrant | null = null;
    if (connected) {
      if ((await this.connected(proof, input.targetDeviceId)) !== input.pairingId)
        throw new PeerTrustError('peer_resource_denied');
    } else {
      const pairingId = await this.connected(proof, input.targetDeviceId);
      if (pairingId !== input.pairingId) throw new PeerTrustError('peer_resource_denied');
      const row = (
        await this.engine.query(
          `SELECT * FROM identity_device_session_grants
           WHERE id=? AND account_id=? AND device_id=? AND pairing_id=? AND resource_id=?
             AND revoked_at IS NULL AND expires_at>?`,
          [
            input.grantId,
            proof.accountId,
            proof.deviceId,
            pairingId,
            input.targetDeviceId,
            await this.trustTime()
          ]
        )
      ).rows[0];
      grant = row ? view(row) : null;
      if (
        !grant ||
        grant.pairingId !== input.pairingId ||
        !grant.session?.sessionIds.includes(input.sessionId) ||
        !grant.session.actions.includes(action)
      )
        throw new PeerTrustError('peer_resource_denied');
    }
    return {
      grant,
      binding: {
        pairingId: input.pairingId,
        grantId: input.grantId,
        revision: grant?.revision ?? 1,
        deviceId: proof.deviceId,
        sessionId: input.sessionId,
        instanceId: input.targetDeviceId,
        accountId: proof.accountId,
        credentialGeneration: proof.generation,
        ...(connected ? { authorization: 'account-device' as const } : {})
      } satisfies CloudPeerSessionBinding
    };
  }

  /**
   * Runs a remote operation under its pairing's key while holding the rows that
   * authorize it, so a revocation, device block, credential retirement or
   * account change waits until the operation has settled.
   */
  async guard<T>(
    binding: CloudPeerSessionBinding,
    action: SessionAction,
    work: () => Promise<T>,
    actor?: { tenantId: string; userId: string }
  ): Promise<T> {
    const at = await this.trustTime();
    const verify = () =>
      this.engine.transact(async (tx) =>
        this.verify(
          tx,
          binding,
          action,
          (await effectiveTrustNow(this.engine, this.now, tx)).effective
        )
      );
    let started = false;
    try {
      return await this.engine.holdRows(
        heldRows(binding, at),
        async () => {
          started = true;
          await verify();
          const value = await work();
          if (action !== 'read')
            await this.engine.query(
              `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
              VALUES(?,?,'host',?,'peer.session.request','session',?,?,?)`,
              [
                actor?.tenantId ?? '',
                actor?.userId ?? null,
                binding.deviceId,
                binding.sessionId,
                JSON.stringify({
                  source: 'peer-device',
                  operation: action,
                  binding,
                  phase: 'authorized'
                }),
                this.now().toISOString()
              ]
            );
          return value;
        },
        pairingKey(binding.pairingId)
      );
    } catch (error) {
      if (
        started ||
        !(error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      )
        throw error;
      await verify();
      throw new PeerTrustError('peer_not_authorized');
    }
  }

  async guardInputCommit(tx: StorageTransaction, binding: CloudPeerSessionBinding) {
    const at = (await effectiveTrustNow(this.engine, this.now, tx)).effective;
    await guardOrDeny(tx, heldRows(binding, at));
    await this.verify(tx, binding, 'input.submit', at);
  }

  private async verify(
    tx: Reader,
    binding: CloudPeerSessionBinding,
    action: SessionAction,
    at: string
  ): Promise<void> {
    const proof: DeviceResourceAuthentication = {
      kind: 'device-resource',
      accountId: binding.accountId,
      deviceId: binding.deviceId,
      generation: binding.credentialGeneration
    };
    if (
      !(await readDeviceAccount(tx, proof, at)) ||
      (await readPairing(
        tx,
        binding.accountId,
        binding.deviceId,
        binding.credentialGeneration,
        at
      )) !== binding.pairingId
    )
      throw new PeerTrustError('peer_not_authorized');
    if (binding.authorization === 'account-device') {
      const instance = await tx.query(
        "SELECT id FROM identity_system_instances WHERE slot='local' AND id=?",
        [binding.instanceId]
      );
      if (binding.grantId !== binding.pairingId || binding.revision !== 1 || !instance.rows.length)
        throw new PeerTrustError('peer_resource_denied');
      return;
    }
    const grant = (
      await tx.query(
        `SELECT scope_json FROM identity_device_session_grants WHERE id=?
         AND account_id=? AND device_id=? AND pairing_id=? AND resource_id=? AND revision=?
         AND revoked_at IS NULL AND expires_at>?`,
        [
          binding.grantId,
          binding.accountId,
          binding.deviceId,
          binding.pairingId,
          binding.instanceId,
          binding.revision,
          at
        ]
      )
    ).rows[0];
    const session = grant
      ? readStoredPeerSessionScope(
          (JSON.parse(String(grant['scope_json'])) as { session: unknown }).session
        )
      : null;
    if (!session?.sessionIds.includes(binding.sessionId) || !session.actions.includes(action))
      throw new PeerTrustError('peer_resource_denied');
  }

  async permitsSession(binding: CloudPeerSessionBinding) {
    try {
      const live = await this.authorize(
        {
          kind: 'device-resource',
          accountId: binding.accountId,
          deviceId: binding.deviceId,
          generation: binding.credentialGeneration
        },
        { ...binding, targetDeviceId: binding.instanceId },
        'input.submit'
      );
      return (
        live.binding.revision === binding.revision &&
        live.binding.authorization === binding.authorization
      );
    } catch {
      return false;
    }
  }

  private async audit(tx: Reader, accountId: string, id: string, action: string, payload: unknown) {
    await tx.query(
      `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
      VALUES('',NULL,'account',?,?,'peer_grant',?,?,?)`,
      [accountId, action, id, JSON.stringify(payload), this.now().toISOString()]
    );
  }
}

/** Holds each selected row until the transaction ends, or denies when one is gone. */
async function guardOrDeny(
  tx: StorageTransaction,
  statements: readonly Pick<GuardStatement, 'sql' | 'params'>[]
): Promise<void> {
  try {
    await tx.guard(statements.map((statement) => ({ ...statement, expectRows: 1 })));
  } catch (error) {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      throw new PeerTrustError('peer_not_authorized');
    throw error;
  }
}

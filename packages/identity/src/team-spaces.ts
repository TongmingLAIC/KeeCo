import { createHash, randomBytes } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { Pool, PoolClient } from 'pg';
import {
  authenticationAudit,
  readAuthenticatedAccount,
  type IdentityAuthentication
} from './account-authentication.js';

export type TeamSpaceFailure =
  | 'team_unavailable'
  | 'team_forbidden'
  | 'invalid_team_input'
  | 'invitation_unavailable'
  | 'invitation_used'
  | 'identity_conflict'
  | 'last_team_owner';
export class TeamSpaceError extends Error {
  constructor(readonly code: TeamSpaceFailure) {
    super(code);
    this.name = 'TeamSpaceError';
  }
}
interface AccountSubject {
  account_id: string;
  email: string;
  display_name: string;
}
interface TeamRow {
  id: string;
  name: string;
  organization_id: string | null;
  version: string;
}
interface MemberRow {
  id: string;
  display_name: string;
  owner: boolean;
}
export interface TeamSpaceView {
  id: string;
  name: string;
  organizationId: string | null;
  version: string;
  contextId: string;
}
export interface TeamMemberView {
  id: string;
  displayName: string;
  role: 'owner' | 'member';
}
const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Team resources keep a stable tenant scope; account membership and the
 * existing role directory are the only membership/permission authorities.
 * Every mutation serializes on the team, then rechecks its live owner. */
export class TeamSpaceService {
  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  constructor(private readonly pool: Pool) {}
  close(): void {
    this.closed = true;
  }
  async drain(): Promise<void> {
    await Promise.allSettled([...this.pending]);
  }

  async create(sourceUserId: IdentityAuthentication, name: string): Promise<TeamSpaceView> {
    name = name.trim();
    if (!name || name.length > 128) throw new TeamSpaceError('invalid_team_input');
    return this.within(sourceUserId, async (client, account) => {
      const id = newEntityId();
      await client.query("INSERT INTO identity_tenants(id,name,kind) VALUES ($1,$2,'team')", [
        id,
        name
      ]);
      await client.query('INSERT INTO identity_team_spaces(tenant_id) VALUES ($1)', [id]);
      const contextId = await this.join(client, account, id, true);
      await this.audit(client, sourceUserId, id, 'team_space.create', { contextId });
      return { id, name, organizationId: null, version: '1', contextId };
    });
  }

  async members(sourceUserId: IdentityAuthentication, teamId: string): Promise<TeamMemberView[]> {
    return this.within(sourceUserId, async (client, account) => {
      await this.team(client, teamId);
      await this.member(client, account.account_id, teamId);
      const result = await client.query<MemberRow>(
        `${memberQuery} WHERE m.tenant_id=$1
        AND m.status='linked' AND u.status='active' AND a.status='active' ORDER BY u.id`,
        [teamId]
      );
      return result.rows.map((row) => ({
        id: row.id,
        displayName: row.display_name,
        role: row.owner ? 'owner' : 'member'
      }));
    });
  }

  async invite(
    sourceUserId: IdentityAuthentication,
    teamId: string,
    expiresInHours = 24
  ): Promise<{ id: string; token: string; expiresAt: string }> {
    if (!Number.isInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > 168)
      throw new TeamSpaceError('invalid_team_input');
    return this.within(sourceUserId, async (client, account) => {
      await this.team(client, teamId);
      const owner = await this.member(client, account.account_id, teamId, true);
      const token = randomBytes(32).toString('base64url');
      const id = newEntityId();
      const expiresAt = new Date(Date.now() + expiresInHours * 3_600_000).toISOString();
      await client.query(
        `INSERT INTO identity_team_invitations(id,tenant_id,token_hash,created_by,expires_at)
        VALUES ($1,$2,$3,$4,$5)`,
        [id, teamId, tokenHash(token), owner.id, expiresAt]
      );
      await this.changed(client, teamId);
      await this.audit(client, sourceUserId, teamId, 'team_space.invite', {
        invitationId: id,
        expiresAt
      });
      return { id, token, expiresAt };
    });
  }

  async revokeInvitation(
    sourceUserId: IdentityAuthentication,
    teamId: string,
    invitationId: string
  ): Promise<void> {
    await this.within(sourceUserId, async (client, account) => {
      await this.team(client, teamId);
      await this.member(client, account.account_id, teamId, true);
      const result = await client.query(
        `UPDATE identity_team_invitations SET revoked_at=COALESCE(revoked_at,now())
        WHERE tenant_id=$1 AND id=$2 AND accepted_at IS NULL`,
        [teamId, invitationId]
      );
      if (result.rowCount !== 1) throw new TeamSpaceError('invitation_unavailable');
      await this.changed(client, teamId);
      await this.audit(client, sourceUserId, teamId, 'team_space.invitation.revoke', {
        invitationId
      });
    });
  }

  async accept(sourceUserId: IdentityAuthentication, token: string): Promise<TeamSpaceView> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new TeamSpaceError('invitation_unavailable');
    return this.within(sourceUserId, async (client, account) => {
      const found = await client.query<{ tenant_id: string }>(
        'SELECT tenant_id FROM identity_team_invitations WHERE token_hash=$1',
        [tokenHash(token)]
      );
      if (!found.rows[0]) throw new TeamSpaceError('invitation_unavailable');
      const team = await this.team(client, found.rows[0].tenant_id);
      const result = await client.query<{
        id: string;
        created_by: string;
        accepted_by: string | null;
        available: boolean;
      }>(
        `SELECT id,created_by,accepted_by,(revoked_at IS NULL AND expires_at>now()) AS available
         FROM identity_team_invitations WHERE token_hash=$1 FOR UPDATE`,
        [tokenHash(token)]
      );
      const invitation = result.rows[0]!;
      if (invitation.accepted_by) {
        const member = await this.member(client, account.account_id, team.id).catch(
          (error: unknown) => {
            if (error instanceof TeamSpaceError) throw new TeamSpaceError('invitation_used');
            throw error;
          }
        );
        if (member.id !== invitation.accepted_by) throw new TeamSpaceError('invitation_used');
        return this.view(team, member.id);
      }
      if (!invitation.available) throw new TeamSpaceError('invitation_unavailable');
      // A bearer invite cannot outlive its issuer's authority to add members.
      const issuer = await client.query<MemberRow>(
        `${memberQuery} WHERE u.id=$1 AND m.tenant_id=$2
        AND m.status='linked' AND u.status='active' AND a.status='active'`,
        [invitation.created_by, team.id]
      );
      if (!issuer.rows[0]?.owner) throw new TeamSpaceError('invitation_unavailable');
      const contextId = await this.join(client, account, team.id, false);
      await client.query(
        'UPDATE identity_team_invitations SET accepted_by=$2,accepted_at=now() WHERE id=$1',
        [invitation.id, contextId]
      );
      const version = await this.changed(client, team.id);
      await this.audit(client, sourceUserId, team.id, 'team_space.join', {
        contextId,
        invitationId: invitation.id
      });
      return this.view({ ...team, version }, contextId);
    });
  }

  async setRole(
    sourceUserId: IdentityAuthentication,
    teamId: string,
    contextId: string,
    role: 'owner' | 'member'
  ): Promise<void> {
    if (role !== 'owner' && role !== 'member') throw new TeamSpaceError('invalid_team_input');
    await this.within(sourceUserId, async (client, account) => {
      await this.team(client, teamId);
      await this.member(client, account.account_id, teamId, true);
      const target = await this.target(client, teamId, contextId);
      if (target.owner && role === 'member')
        await this.requireOtherOwner(client, teamId, contextId);
      await this.bindRole(client, contextId, role === 'owner');
      await this.changed(client, teamId);
      await this.audit(client, sourceUserId, teamId, 'team_space.member.role', { contextId, role });
    });
  }

  async remove(
    sourceUserId: IdentityAuthentication,
    teamId: string,
    contextId: string
  ): Promise<void> {
    await this.within(sourceUserId, async (client, account) => {
      await this.team(client, teamId);
      await this.member(client, account.account_id, teamId, true);
      const target = await this.target(client, teamId, contextId);
      if (target.owner) await this.requireOtherOwner(client, teamId, contextId);
      await client.query(
        "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
        [contextId]
      );
      await client.query(
        "UPDATE identity_users SET status='suspended',updated_at=now() WHERE id=$1",
        [contextId]
      );
      await client.query(
        'UPDATE identity_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL',
        [contextId]
      );
      await this.changed(client, teamId);
      await this.audit(client, sourceUserId, teamId, 'team_space.member.remove', { contextId });
    });
  }

  private within<T>(
    sourceUserId: IdentityAuthentication,
    work: (client: PoolClient, account: AccountSubject) => Promise<T>
  ): Promise<T> {
    if (this.closed) return Promise.reject(new TeamSpaceError('team_unavailable'));
    const call = this.transaction(sourceUserId, work);
    this.pending.add(call);
    void call.finally(() => this.pending.delete(call)).catch(() => undefined);
    return call;
  }
  private async transaction<T>(
    sourceUserId: IdentityAuthentication,
    work: (client: PoolClient, account: AccountSubject) => Promise<T>
  ): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const independent =
        typeof sourceUserId === 'string'
          ? null
          : await readAuthenticatedAccount(client, sourceUserId, true);
      const result =
        typeof sourceUserId !== 'string'
          ? { rows: independent ? [independent] : [] }
          : await client.query<AccountSubject>(
              `SELECT u.id,u.email,u.display_name,m.account_id
        FROM identity_users u JOIN identity_account_memberships m ON m.user_id=u.id AND m.status='linked'
        JOIN identity_accounts a ON a.id=m.account_id AND a.owner_user_id=u.id AND a.authentication_mode='account' AND a.status='active'
        JOIN identity_tenants t ON t.id=u.tenant_id AND t.status='active' AND NOT t.sso_required
        WHERE u.id=$1 AND u.status='active' FOR UPDATE OF a`,
              [sourceUserId]
            );
      if (!result.rows[0]) throw new TeamSpaceError('team_forbidden');
      const value = await work(client, result.rows[0]);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async team(client: PoolClient, teamId: string): Promise<TeamRow> {
    const result = await client.query<TeamRow>(
      `SELECT t.id,t.name,s.organization_id,s.version::text
      FROM identity_team_spaces s JOIN identity_tenants t ON t.id=s.tenant_id
      WHERE t.id=$1 AND t.kind='team' AND t.status='active' FOR UPDATE OF t,s`,
      [teamId]
    );
    if (!result.rows[0]) throw new TeamSpaceError('team_unavailable');
    return result.rows[0];
  }

  private async member(
    client: PoolClient,
    accountId: string,
    teamId: string,
    owner = false
  ): Promise<MemberRow> {
    const result = await client.query<MemberRow>(
      `${memberQuery} WHERE m.account_id=$1 AND m.tenant_id=$2
      AND m.status='linked' AND u.status='active' AND a.status='active'`,
      [accountId, teamId]
    );
    const row = result.rows[0];
    if (!row || (owner && !row.owner)) throw new TeamSpaceError('team_forbidden');
    return row;
  }

  private async target(client: PoolClient, teamId: string, contextId: string): Promise<MemberRow> {
    const result = await client.query<MemberRow>(
      `${memberQuery} WHERE u.id=$1 AND m.tenant_id=$2
      AND m.status='linked' AND u.status='active'`,
      [contextId, teamId]
    );
    if (!result.rows[0]) throw new TeamSpaceError('team_unavailable');
    return result.rows[0];
  }

  private async requireOtherOwner(
    client: PoolClient,
    teamId: string,
    contextId: string
  ): Promise<void> {
    const result = await client.query<MemberRow>(
      `${memberQuery} WHERE m.tenant_id=$1 AND u.id<>$2
      AND m.status='linked' AND u.status='active' AND a.status='active'`,
      [teamId, contextId]
    );
    if (!result.rows.some((row) => row.owner)) throw new TeamSpaceError('last_team_owner');
  }

  private async join(
    client: PoolClient,
    account: AccountSubject,
    teamId: string,
    owner: boolean
  ): Promise<string> {
    const existing = await client.query<{ user_id: string; status: string }>(
      'SELECT user_id,status FROM identity_account_memberships WHERE account_id=$1 AND tenant_id=$2 FOR UPDATE',
      [account.account_id, teamId]
    );
    const prior = existing.rows[0];
    if (prior?.status === 'linked') {
      const member = await this.member(client, account.account_id, teamId);
      return member.id;
    }
    if (prior) {
      // A fresh owner-issued invitation is consent to rejoin. Preserve old
      // authorship, but never restore a former administrator's privileges.
      await client.query(
        "UPDATE identity_account_memberships SET status='linked',left_at=NULL,linked_at=now() WHERE user_id=$1",
        [prior.user_id]
      );
      await client.query("UPDATE identity_users SET status='active',updated_at=now() WHERE id=$1", [
        prior.user_id
      ]);
      await this.bindRole(client, prior.user_id, false);
      return prior.user_id;
    }
    const conflict = await client.query(
      'SELECT 1 FROM identity_users WHERE tenant_id=$1 AND email=$2',
      [teamId, account.email]
    );
    if (conflict.rowCount) throw new TeamSpaceError('identity_conflict');
    const id = newEntityId();
    await client.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES ($1,$2,$3)',
      [id, account.account_id, teamId]
    );
    await client.query(
      `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,password_change_required,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'active','[]'::jsonb,$5,false,now(),now())`,
      [
        id,
        teamId,
        account.email,
        account.display_name,
        `unusable:${randomBytes(24).toString('base64')}`
      ]
    );
    await this.bindRole(client, id, owner);
    return id;
  }

  private async bindRole(client: PoolClient, userId: string, owner: boolean): Promise<void> {
    // Team roles replace the member's effective team authority. Imported or
    // historical custom grants must not survive a demotion or a fresh rejoin.
    await client.query(
      `UPDATE identity_tenant_role_assignments assignment SET status='inactive'
      FROM identity_users u WHERE assignment.user_id=u.id AND assignment.tenant_id=u.tenant_id AND u.id=$1`,
      [userId]
    );
    await client.query('DELETE FROM identity_user_roles WHERE user_id=$1', [userId]);
    const result = await client.query(
      `INSERT INTO identity_user_roles(user_id,role_id)
      SELECT $1,id FROM identity_roles WHERE code=$2 AND NOT deleted`,
      [userId, owner ? 'tenant_admin' : 'member']
    );
    if (result.rowCount !== 1) throw new Error('团队成员更新期间角色目录已变化。');
    await client.query(
      `UPDATE identity_users u SET roles=(SELECT jsonb_agg(r.code ORDER BY r.code)
      FROM identity_user_roles ur JOIN identity_roles r ON r.id=ur.role_id WHERE ur.user_id=u.id) WHERE u.id=$1`,
      [userId]
    );
  }
  private async changed(client: PoolClient, teamId: string): Promise<string> {
    const result = await client.query<{ version: string }>(
      'UPDATE identity_team_spaces SET version=version+1 WHERE tenant_id=$1 RETURNING version::text',
      [teamId]
    );
    return result.rows[0]!.version;
  }
  private view(team: TeamRow, contextId: string): TeamSpaceView {
    return {
      id: team.id,
      name: team.name,
      organizationId: team.organization_id,
      version: team.version,
      contextId
    };
  }
  private async audit(
    client: PoolClient,
    actor: IdentityAuthentication,
    teamId: string,
    action: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const audit = authenticationAudit(actor);
    await client.query(
      `INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at,actor_kind,actor_subject_id)
      VALUES ($1,$2,$3,'team_space',$1,$4,now(),$5,$6)`,
      [teamId, audit.userId, action, JSON.stringify(payload), audit.kind, audit.subjectId]
    );
  }
}
const memberQuery = `SELECT u.id,u.display_name,EXISTS(SELECT 1 FROM identity_user_roles ur
  JOIN identity_roles r ON r.id=ur.role_id AND NOT r.deleted WHERE ur.user_id=u.id AND r.code='tenant_admin') AS owner
  FROM identity_account_memberships m JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id
  JOIN identity_accounts a ON a.id=m.account_id`;

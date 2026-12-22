import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { pgExecutor, pgTransaction } from '@keeco/storage';
import type { Pool, PoolClient } from 'pg';
import {
  parseOrgSyncSourceProof,
  provenOrgSnapshotDigest,
  type OrgSyncSourceAuthority,
  type OrgSyncSourceReader,
  type OrgSyncSourceProof
} from './org-sync-source-proof.js';

/** Skips can veto destructive replacement. They never authorize changes
 * and the member display names are not part of the approved digest. */
export interface OrgSnapshotWarning {
  kind: 'member_without_email' | 'duplicate_email';
  id: string;
  name: string;
}

export interface OrgSnapshot {
  externalOrgId: string;
  departments: {
    id: string;
    name: string;
    parentId: string | null;
    representsOrganization?: boolean;
  }[];
  users: { id: string; email: string; name: string; departmentIds: string[] }[];
  sourceProof?: OrgSyncSourceProof;
  warnings?: OrgSnapshotWarning[];
}
type ReplacementEntry = [string, string, string, string | null, string[]];
interface ReplacementPlan {
  version: 1;
  entries: ReplacementEntry[];
}

export interface OrgSyncInput {
  tenantId: string;
  actorId: string;
  provider: string;
  strategy: 'merge' | 'replace';
  targetTeamId: string;
  idempotencyKey: string;
  confirmReplace?: boolean;
  snapshotDigest?: string;
  /** Server-derived request hostname; never accepted from the sync body. */
  loginHostname?: string;
}
export class OrgSyncError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class OrgSyncService {
  constructor(
    private readonly pool: Pool,
    private readonly load: (
      tenantId: string,
      provider: OrgSyncInput['provider'],
      loginHostname?: string
    ) => Promise<OrgSnapshot>,
    private readonly sourceAuthority?: OrgSyncSourceAuthority
  ) {}

  async preview(input: OrgSyncInput) {
    input = structuredClone(input);
    const tenant = await pgExecutor(this.pool).query<{ kind: string }>(
      'SELECT kind FROM identity_tenants WHERE id=$1',
      [input.tenantId]
    );
    if (tenant.rows[0]?.kind !== 'organization')
      throw new OrgSyncError(
        'organization_required',
        'Organization sync requires an organization tenant',
        404
      );
    if (
      input.targetTeamId &&
      !(
        await pgExecutor(this.pool).query(
          'SELECT 1 FROM teams WHERE tenant_id=$1 AND id=$2 AND deleted=false',
          [input.tenantId, input.targetTeamId]
        )
      ).rowCount
    )
      throw new OrgSyncError(
        'target_team_missing',
        'Target team does not belong to this tenant',
        404
      );
    const snapshot = structuredClone(
      await this.load(input.tenantId, input.provider, input.loginHostname)
    );
    this.validate(snapshot);
    const proof =
      snapshot.sourceProof || this.sourceAuthority ? this.sourceProof(input, snapshot) : null;
    return pgTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `org-sync:${input.tenantId}`
      ]);
      if (proof) await this.verifySource(client, input, proof, 'preview');
      const currentTenant = await client.query<{ kind: string }>(
        'SELECT kind FROM identity_tenants WHERE id=$1 FOR SHARE',
        [input.tenantId]
      );
      if (currentTenant.rows[0]?.kind !== 'organization')
        throw new OrgSyncError(
          'organization_required',
          'Organization sync requires an organization tenant',
          404
        );
      const matchedUsers = new Map<string, string>();
      for (const user of snapshot.users) {
        const match = await this.emailMatch(
          client,
          input.tenantId,
          user.email.trim().toLowerCase()
        );
        if (match.userId) matchedUsers.set(user.id, match.userId);
      }
      const sourceDigest = proof
        ? provenOrgSnapshotDigest(input, snapshot)
        : digest({
            provider: input.provider,
            loginHostname: input.loginHostname ?? '',
            targetTeamId: input.targetTeamId,
            strategy: input.strategy,
            snapshot
          });
      const saveSnapshot = (database: Pool | PoolClient) =>
        database.query(
          'INSERT INTO org_sync_snapshots (tenant_id,digest,provider,snapshot) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,digest) DO UPDATE SET created_at=now()',
          [
            input.tenantId,
            snapshotDigest,
            input.provider,
            JSON.stringify({
              ...snapshot,
              loginHostname: input.loginHostname ?? '',
              targetTeamId: input.targetTeamId,
              strategy: input.strategy,
              ...(replacementPlan ? { replacementPlan } : {})
            })
          ]
        );
      const existingTeams = await client.query<{
        external_id: string;
        team_id: string;
      }>('SELECT external_id,team_id FROM org_sync_teams WHERE tenant_id=$1 AND provider=$2', [
        input.tenantId,
        input.provider
      ]);
      const existingUsers = await client.query<{ id: string; email: string }>(
        'SELECT id,email FROM identity_users WHERE tenant_id=$1',
        [input.tenantId]
      );
      const knownTeams = (
        await client.query<{
          id: string;
          name: string;
          parent_team_id: string | null;
        }>(
          'SELECT id,name,parent_team_id FROM teams WHERE tenant_id=$1 AND deleted=false ORDER BY id',
          [input.tenantId]
        )
      ).rows;
      // Symbols represent proposed teams only within this calculation. Preview
      // allocates no entity IDs and writes no teams or source mappings.
      type PlannedTeam = string | symbol;
      const known = new Map(knownTeams.map((team) => [team.id, team]));
      const target = input.targetTeamId ? known.get(input.targetTeamId) : undefined;
      if (input.targetTeamId && !target)
        throw new OrgSyncError(
          'target_team_missing',
          'Target team is unavailable in this tenant',
          404
        );
      const observed = new Map<string, { name: string; parent_team_id: string | null }>();
      if (target) observed.set(target.id, target);
      const mapped = new Map<string, string>();
      const reserved = new Set(existingTeams.rows.map((row) => row.team_id));
      const proposedParents = new Map<PlannedTeam, PlannedTeam | null>(
        knownTeams.map((team) => [team.id, team.parent_team_id])
      );
      const candidates: { id: PlannedTeam; name: string; parent_team_id: PlannedTeam | null }[] =
        knownTeams.map((team) => ({ ...team }));
      const resolvedTeams = new Map<string, PlannedTeam>();
      const assigned = new Set<PlannedTeam>();
      const pendingTeams = [...snapshot.departments];
      let departmentsUpdated = 0;
      while (pendingTeams.length) {
        const index = pendingTeams.findIndex(
          (d) => d.parentId === null || resolvedTeams.has(d.parentId)
        );
        const department = pendingTeams.splice(index, 1)[0]!;
        const parentId =
          department.parentId === null
            ? input.targetTeamId || null
            : resolvedTeams.get(department.parentId)!;
        const destinationRoot =
          department.representsOrganization === true &&
          department.parentId === null &&
          input.targetTeamId;
        const mapping = existingTeams.rows.find((row) => row.external_id === department.id);
        if (mapping) {
          if (
            !known.has(mapping.team_id) ||
            (destinationRoot && mapping.team_id !== input.targetTeamId)
          )
            this.teamConflict();
          mapped.set(department.id, mapping.team_id);
        }
        const existing =
          mapping?.team_id ||
          destinationRoot ||
          candidates.find(
            (team) =>
              !assigned.has(team.id) &&
              !(typeof team.id === 'string' && reserved.has(team.id)) &&
              team.name === department.name &&
              team.parent_team_id === parentId
          )?.id;
        const id = existing || Symbol('proposed department');
        if (assigned.has(id)) this.teamConflict();
        assigned.add(id);
        resolvedTeams.set(department.id, id);
        if (typeof id === 'string') {
          observed.set(id, known.get(id)!);
          departmentsUpdated++;
        }
        if (!destinationRoot) {
          proposedParents.set(id, parentId);
          const candidate = candidates.find((team) => team.id === id);
          if (candidate) {
            candidate.name = department.name;
            candidate.parent_team_id = parentId;
          } else candidates.push({ id, name: department.name, parent_team_id: parentId });
        }
      }
      const verified = new Set<PlannedTeam>();
      for (const id of [...assigned, ...(target ? [target.id] : [])]) {
        const path = new Set<PlannedTeam>();
        let current: PlannedTeam | null = id;
        while (current !== null && !verified.has(current)) {
          if (!proposedParents.has(current) || path.has(current)) this.teamConflict();
          path.add(current);
          current = proposedParents.get(current)!;
        }
        for (const team of path) verified.add(team);
      }
      const emails = new Set(existingUsers.rows.map((row) => row.email.trim().toLowerCase()));
      const mappedUsers = await client.query<{ external_id: string; user_id: string }>(
        'SELECT external_id,user_id FROM org_sync_users WHERE tenant_id=$1 AND provider=$2',
        [input.tenantId, input.provider]
      );
      const mappedIds = new Set(mappedUsers.rows.map((row) => row.external_id));
      const knownUsers = new Set(existingUsers.rows.map((row) => row.id));
      const desiredMemberships = new Set<string>();
      const memberIds = new Set<string>();
      for (const user of snapshot.users) {
        const mappedUser = mappedUsers.rows.find((row) => row.external_id === user.id)?.user_id;
        const matchedUser = matchedUsers.get(user.id);
        if (
          mappedUser &&
          (!knownUsers.has(mappedUser) || (matchedUser && mappedUser !== matchedUser))
        )
          throw new OrgSyncError(
            'org_email_conflict',
            'Directory member binding changed; preview again',
            409
          );
        const userId = mappedUser ?? matchedUser;
        if (userId) {
          memberIds.add(userId);
          for (const departmentId of new Set(user.departmentIds)) {
            const teamId = resolvedTeams.get(departmentId);
            if (typeof teamId === 'string') desiredMemberships.add(`${teamId}:${userId}`);
          }
        }
      }
      await this.verifyFeishuMembers(client, input, memberIds);
      const replacementPlan =
        input.strategy === 'replace'
          ? await this.readReplacementPlan(client, input, desiredMemberships)
          : null;
      this.checkFeishuReplacement(input, snapshot, replacementPlan);
      const snapshotDigest = this.replacementDigest(sourceDigest, replacementPlan);
      await this.verifyTeams(client, input, observed, mapped);
      await saveSnapshot(client);
      if (proof) await this.verifySource(client, input, proof, 'preview');
      await this.verifyTeams(client, input, observed, mapped);
      if (replacementPlan)
        this.assertReplacementPlan(
          replacementPlan,
          await this.readReplacementPlan(client, input, desiredMemberships)
        );
      if (proof) await this.verifySourceTime(client, proof);
      return {
        source: input.provider,
        externalOrgId: snapshot.externalOrgId,
        mode: 'dry_run',
        strategy: input.strategy,
        snapshotDigest,
        summary: {
          departmentsCreated: snapshot.departments.length - departmentsUpdated,
          departmentsUpdated,
          usersCreated: snapshot.users.filter(
            (row) => !mappedIds.has(row.id) && !emails.has(row.email.trim().toLowerCase())
          ).length,
          usersUpdated: snapshot.users.filter(
            (row) => mappedIds.has(row.id) || emails.has(row.email.trim().toLowerCase())
          ).length,
          membershipsUpserted: snapshot.users.reduce(
            (count, row) => count + new Set(row.departmentIds).size,
            0
          ),
          membershipsRemoved:
            replacementPlan?.entries.filter((row) => row[3] !== null && row[4].length === 0)
              .length ?? 0
        },
        issues: snapshot.warnings ?? []
      };
    });
  }

  async apply(input: OrgSyncInput) {
    input = structuredClone(input);
    if (!input.snapshotDigest || !input.idempotencyKey || input.idempotencyKey.length > 200)
      throw new OrgSyncError(
        'invalid_sync_request',
        'Snapshot digest and idempotency key are required'
      );
    if (input.strategy === 'replace' && !input.confirmReplace)
      throw new OrgSyncError(
        'replace_confirmation_required',
        'Replace requires explicit confirmation'
      );
    const requestDigest = digest({ ...input, idempotencyKey: undefined });
    return pgTransaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `org-sync:${input.tenantId}`
      ]);
      const previous = await client.query<{
        request_digest: string;
        result: Record<string, unknown>;
      }>(
        'SELECT request_digest,result FROM org_sync_operations WHERE tenant_id=$1 AND idempotency_key=$2',
        [input.tenantId, input.idempotencyKey]
      );
      if (previous.rows[0]) {
        if (previous.rows[0].request_digest !== requestDigest)
          throw new OrgSyncError(
            'idempotency_conflict',
            'Idempotency key belongs to a different sync',
            409
          );
        return { ...previous.rows[0].result, reused: true };
      }
      const stored = await client.query<{
        snapshot: OrgSnapshot & {
          targetTeamId: string;
          strategy: string;
          loginHostname?: string;
          replacementPlan?: unknown;
        };
        provider: string;
      }>(
        "SELECT snapshot,provider FROM org_sync_snapshots WHERE tenant_id=$1 AND digest=$2 AND created_at > now() - interval '1 hour'",
        [input.tenantId, input.snapshotDigest]
      );
      const snapshot = stored.rows[0]?.snapshot;
      if (
        !snapshot ||
        stored.rows[0]?.provider !== input.provider ||
        snapshot.strategy !== input.strategy ||
        snapshot.targetTeamId !== input.targetTeamId ||
        (snapshot.loginHostname ?? '') !== (input.loginHostname ?? '')
      )
        throw new OrgSyncError(
          'snapshot_conflict',
          'Preview expired or does not match this operation',
          409
        );
      this.validate(snapshot);
      if (!this.sourceAuthority)
        throw new OrgSyncError('org_source_authority_unavailable', '目录来源验证尚不可用。', 503);
      const proof = this.sourceProof(input, snapshot);
      const replacementPlan =
        input.strategy === 'replace' ? this.parseReplacementPlan(snapshot.replacementPlan) : null;
      this.checkFeishuReplacement(input, snapshot, replacementPlan);
      if (
        this.replacementDigest(provenOrgSnapshotDigest(input, snapshot), replacementPlan) !==
        input.snapshotDigest
      )
        throw new OrgSyncError('snapshot_conflict', 'Preview content changed; preview again', 409);
      await this.verifySource(client, input, proof, 'apply');
      const destinations = new Map<string, { name: string; parent_team_id: string | null }>();
      if (input.targetTeamId) {
        const target = await client.query<{ name: string; parent_team_id: string | null }>(
          'SELECT name,parent_team_id FROM teams WHERE tenant_id=$1 AND id=$2 AND deleted=false FOR UPDATE',
          [input.tenantId, input.targetTeamId]
        );
        if (!target.rows[0])
          throw new OrgSyncError(
            'target_team_missing',
            'Target team is unavailable in this tenant',
            404
          );
        destinations.set(input.targetTeamId, target.rows[0]);
      }
      const tenant = await client.query<{ kind: string }>(
        'SELECT kind FROM identity_tenants WHERE id=$1 FOR UPDATE',
        [input.tenantId]
      );
      if (tenant.rows[0]?.kind !== 'organization')
        throw new OrgSyncError(
          'organization_required',
          'Organization sync requires an organization tenant',
          404
        );
      const summary = {
        departmentsCreated: 0,
        departmentsUpdated: 0,
        usersCreated: 0,
        usersUpdated: 0,
        membershipsUpserted: 0,
        membershipsRemoved: 0
      };
      await client.query(
        'INSERT INTO org_sync_sources (tenant_id,provider,external_org_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [input.tenantId, input.provider, snapshot.externalOrgId]
      );
      const source = await client.query<{ external_org_id: string }>(
        'SELECT external_org_id FROM org_sync_sources WHERE tenant_id=$1 AND provider=$2',
        [input.tenantId, input.provider]
      );
      if (source.rows[0]?.external_org_id !== snapshot.externalOrgId)
        throw new OrgSyncError(
          'source_organization_conflict',
          'Sync source changed organization; explicit migration is required',
          409
        );
      const teams = new Map<string, string>();
      const pending = [...snapshot.departments];
      while (pending.length) {
        const index = pending.findIndex((d) => d.parentId === null || teams.has(d.parentId));
        const department = pending.splice(index, 1)[0]!;
        const parentId = department.parentId
          ? teams.get(department.parentId)!
          : input.targetTeamId || null;
        // An application may declare its synthetic organization root.
        const destinationRoot =
          department.representsOrganization === true &&
          department.parentId === null &&
          input.targetTeamId;
        const mapping = await client.query<{ team_id: string }>(
          'SELECT team_id FROM org_sync_teams WHERE tenant_id=$1 AND provider=$2 AND external_id=$3',
          [input.tenantId, input.provider, department.id]
        );
        let teamId = mapping.rows[0]?.team_id;
        if (
          teamId &&
          !(
            await client.query(
              'SELECT 1 FROM teams WHERE tenant_id=$1 AND id=$2 AND deleted=false FOR UPDATE',
              [input.tenantId, teamId]
            )
          ).rowCount
        )
          this.teamConflict();
        if (destinationRoot && teamId && teamId !== input.targetTeamId)
          throw new OrgSyncError(
            'target_team_conflict',
            '已同步的组织根团队与目标团队不同，请保持原同步去向。',
            409
          );
        if (!teamId) {
          const existing = await client.query<{ id: string }>(
            'SELECT id FROM teams WHERE tenant_id=$1 AND parent_team_id IS NOT DISTINCT FROM $2 AND name=$3 AND deleted=false AND NOT (id=ANY($4)) AND NOT EXISTS (SELECT 1 FROM org_sync_teams m WHERE m.tenant_id=$1 AND m.provider=$5 AND m.team_id=teams.id) ORDER BY id FOR UPDATE',
            [input.tenantId, parentId, department.name, [...teams.values()], input.provider]
          );
          teamId = destinationRoot || existing.rows[0]?.id;
          if (!teamId) {
            teamId = newEntityId();
            await client.query(
              'INSERT INTO teams (id,tenant_id,name,created_by,parent_team_id) VALUES ($1,$2,$3,$4,$5)',
              [teamId, input.tenantId, department.name, input.actorId, parentId]
            );
            summary.departmentsCreated++;
          } else summary.departmentsUpdated++;
          await client.query(
            'INSERT INTO org_sync_teams (tenant_id,provider,external_id,team_id) VALUES ($1,$2,$3,$4)',
            [input.tenantId, input.provider, department.id, teamId]
          );
        } else {
          if (!destinationRoot) {
            if (teamId === parentId)
              throw new OrgSyncError('target_team_conflict', '同步目标不能位于来源团队内部。', 409);
            await client.query(
              `UPDATE teams SET name=$3,parent_team_id=$4,updated_at=now()
               WHERE id=$1 AND tenant_id=$2
                 AND ($5 <> 'feishu' OR name IS DISTINCT FROM $3 OR parent_team_id IS DISTINCT FROM $4)`,
              [teamId, input.tenantId, department.name, parentId, input.provider]
            );
          }
          summary.departmentsUpdated++;
        }
        if ([...teams.values()].includes(teamId)) this.teamConflict();
        if (!destinationRoot)
          destinations.set(teamId, { name: department.name, parent_team_id: parentId });
        teams.set(department.id, teamId);
      }
      const desired = new Set<string>();
      const memberIds = new Set<string>();
      for (const user of snapshot.users) {
        const email = user.email.trim().toLowerCase();
        const mapped = (
          await client.query<{ id: string }>(
            'SELECT u.id FROM org_sync_users s JOIN identity_users u ON u.id=s.user_id AND u.tenant_id=s.tenant_id WHERE s.tenant_id=$1 AND s.provider=$2 AND s.external_id=$3',
            [input.tenantId, input.provider, user.id]
          )
        ).rows[0];
        const matches = await this.emailMatch(client, input.tenantId, email);
        if (mapped && matches.userId && mapped.id !== matches.userId)
          throw new OrgSyncError(
            'org_email_conflict',
            '飞书成员绑定与邮箱对应账号冲突，已停止同步。',
            409
          );
        let account = mapped ?? (matches.userId ? { id: matches.userId } : undefined);
        if (mapped && matches.accountId) {
          const owner = await client.query<{ account_id: string }>(
            'SELECT account_id FROM identity_account_memberships WHERE user_id=$1',
            [mapped.id]
          );
          if (owner.rows[0] && owner.rows[0].account_id !== matches.accountId)
            throw new OrgSyncError(
              'org_email_conflict',
              '飞书邮箱已属于其他账号，已停止同步。',
              409
            );
        }
        if (!account) {
          account = { id: newEntityId() };
          await client.query(
            `INSERT INTO identity_users (id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES ($1,$2,$3,$4,'active','["member"]',$5,now(),now())`,
            [account.id, input.tenantId, email, user.name, 'unusable:directory']
          );
          await client.query(
            "INSERT INTO identity_user_roles (user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='member'",
            [account.id]
          );
          summary.usersCreated++;
          if (matches.accountId)
            await client.query(
              'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
              [account.id, matches.accountId, input.tenantId]
            );
        } else {
          await client.query(
            `UPDATE identity_users SET display_name=$2,email=$3,updated_at=now()
             WHERE id=$1 AND ($4 <> 'feishu' OR display_name IS DISTINCT FROM $2 OR email IS DISTINCT FROM $3)`,
            [account.id, user.name, email, input.provider]
          );
          summary.usersUpdated++;
        }
        memberIds.add(account.id);
        if (matches.accountId)
          await client.query(
            'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3) ON CONFLICT(user_id) DO NOTHING',
            [account.id, matches.accountId, input.tenantId]
          );
        await client.query(
          'INSERT INTO org_sync_users (tenant_id,provider,external_id,user_id) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,provider,external_id) DO NOTHING',
          [input.tenantId, input.provider, user.id, account.id]
        );
        for (const departmentId of new Set(user.departmentIds)) {
          const teamId = teams.get(departmentId)!;
          desired.add(`${teamId}:${account.id}`);
          const inserted = await client.query(
            'INSERT INTO team_members (team_id,user_id,added_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING team_id',
            [teamId, account.id, input.actorId]
          );
          if (inserted.rowCount)
            await client.query(
              'INSERT INTO org_sync_memberships (tenant_id,provider,team_id,user_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',
              [input.tenantId, input.provider, teamId, account.id]
            );
          summary.membershipsUpserted++;
        }
      }
      const removalSubjects = new Set<string>();
      if (input.strategy === 'replace') {
        this.assertReplacementPlan(
          replacementPlan!,
          await this.readReplacementPlan(client, input, desired)
        );
        const owned = await client.query<{ team_id: string; user_id: string }>(
          'SELECT team_id,user_id FROM org_sync_memberships WHERE tenant_id=$1 AND provider=$2 ORDER BY team_id,user_id FOR UPDATE',
          [input.tenantId, input.provider]
        );
        for (const row of owned.rows)
          if (!desired.has(`${row.team_id}:${row.user_id}`)) {
            const team = await client.query<{ name: string; parent_team_id: string | null }>(
              'SELECT name,parent_team_id FROM teams WHERE id=$1 AND tenant_id=$2 AND deleted=false FOR UPDATE',
              [row.team_id, input.tenantId]
            );
            const member = await client.query(
              'SELECT 1 FROM identity_users WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
              [row.user_id, input.tenantId]
            );
            if (!team.rows[0] || !member.rowCount)
              throw new OrgSyncError(
                'org_membership_conflict',
                'Source membership no longer belongs to this organization',
                409
              );
            if (!destinations.has(row.team_id)) destinations.set(row.team_id, team.rows[0]);
            removalSubjects.add(row.user_id);
            const removed = await client.query(
              `DELETE FROM team_members WHERE team_id=$1 AND user_id=$2 AND NOT EXISTS (
                SELECT 1 FROM org_sync_memberships WHERE tenant_id=$3 AND provider<>$4 AND team_id=$1 AND user_id=$2
              )`,
              [row.team_id, row.user_id, input.tenantId, input.provider]
            );
            await client.query(
              'DELETE FROM org_sync_memberships WHERE tenant_id=$1 AND provider=$2 AND team_id=$3 AND user_id=$4',
              [input.tenantId, input.provider, row.team_id, row.user_id]
            );
            summary.membershipsRemoved += removed.rowCount ?? 0;
          }
      }
      const runId = newEntityId();
      const result = {
        runId,
        source: input.provider,
        externalOrgId: snapshot.externalOrgId,
        mode: 'apply',
        strategy: input.strategy,
        snapshotDigest: input.snapshotDigest,
        summary,
        issues: snapshot.warnings ?? []
      };
      await client.query(
        "INSERT INTO org_import_runs (id,tenant_id,mode,source,status,summary,created_by) VALUES ($1,$2,'apply',$3,'completed',$4,$5)",
        [runId, input.tenantId, input.provider, JSON.stringify(summary), input.actorId]
      );
      await client.query(
        'INSERT INTO org_sync_operations (tenant_id,idempotency_key,request_digest,result) VALUES ($1,$2,$3,$4)',
        [input.tenantId, input.idempotencyKey, requestDigest, JSON.stringify(result)]
      );
      await this.verifySource(client, input, proof, 'apply');
      await this.verifyTeams(client, input, destinations, teams);
      await this.verifyFeishuMembers(client, input, memberIds);
      if (
        removalSubjects.size &&
        (
          await client.query(
            'SELECT id FROM identity_users WHERE id=ANY($1) AND tenant_id=$2 FOR UPDATE',
            [[...removalSubjects], input.tenantId]
          )
        ).rowCount !== removalSubjects.size
      )
        throw new OrgSyncError(
          'org_membership_conflict',
          'Source membership no longer belongs to this organization',
          409
        );
      await this.verifySourceTime(client, proof);
      return result;
    });
  }

  private checkFeishuReplacement(
    input: OrgSyncInput,
    snapshot: OrgSnapshot,
    plan: ReplacementPlan | null
  ) {
    if (
      input.provider === 'feishu' &&
      plan?.entries.length &&
      snapshot.warnings?.some(
        ({ kind }) => kind === 'member_without_email' || kind === 'duplicate_email'
      )
    )
      throw new OrgSyncError(
        'org_directory_incomplete',
        '飞书有成员因邮箱缺失或重复被跳过，无法确认应移除的成员关系。请改用合并更新，或补齐邮箱后重新预览。',
        409
      );
  }

  // A mapped member can change email in Feishu. Looking up only the new
  // address would miss a suspended member or revoked account association.
  private async verifyFeishuMembers(
    client: PoolClient,
    input: OrgSyncInput,
    members: ReadonlySet<string>
  ) {
    if (input.provider !== 'feishu' || !members.size) return;
    const ids = [...members];
    const active = await client.query(
      `SELECT id FROM identity_users WHERE tenant_id=$1 AND id=ANY($2) AND status='active' FOR SHARE`,
      [input.tenantId, ids]
    );
    const links = await client.query<{
      tenant_id: string;
      status: string;
      account_status: string;
    }>(
      `SELECT m.tenant_id,m.status,a.status AS account_status
       FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id
       WHERE m.user_id=ANY($1) FOR SHARE OF m,a`,
      [ids]
    );
    if (
      active.rowCount !== members.size ||
      links.rows.some(
        (link) =>
          link.tenant_id !== input.tenantId ||
          link.status !== 'linked' ||
          link.account_status !== 'active'
      )
    )
      throw new OrgSyncError(
        'org_email_conflict',
        '飞书成员对应的账号或企业成员关系已停用，请核验后重新预览。',
        409
      );
  }

  private replacementDigest(sourceDigest: string, plan: ReplacementPlan | null) {
    return plan
      ? digest({ version: 'keeco-org-replacement-v1', sourceDigest, entries: plan.entries })
      : sourceDigest;
  }

  private parseReplacementPlan(value: unknown): ReplacementPlan {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const plan = value as Record<string, unknown>;
      const stamp = (v: unknown) => typeof v === 'string' && /^\d+:\(\d+,\d+\)$/.test(v);
      if (
        plan['version'] === 1 &&
        Object.keys(plan).length === 2 &&
        Array.isArray(plan['entries']) &&
        plan['entries'].every(
          (row: unknown) =>
            Array.isArray(row) &&
            row.length === 5 &&
            typeof row[0] === 'string' &&
            !!row[0] &&
            typeof row[1] === 'string' &&
            !!row[1] &&
            stamp(row[2]) &&
            (row[3] === null || stamp(row[3])) &&
            Array.isArray(row[4]) &&
            row[4].every((source: unknown) => typeof source === 'string')
        )
      ) {
        return { version: 1, entries: structuredClone(plan['entries']) as ReplacementEntry[] };
      }
    }
    throw new OrgSyncError(
      'replacement_preview_required',
      '请重新预览并确认要移除的成员关系。',
      409
    );
  }

  private assertReplacementPlan(expected: ReplacementPlan, current: ReplacementPlan) {
    if (digest(expected.entries) !== digest(current.entries))
      throw new OrgSyncError(
        'replacement_preview_changed',
        '成员关系已变化，请重新预览后再确认替换。',
        409
      );
  }

  private async readReplacementPlan(
    client: PoolClient,
    input: OrgSyncInput,
    desired: ReadonlySet<string>
  ): Promise<ReplacementPlan> {
    const owned = await client.query<{ team_id: string; user_id: string; revision: string }>(
      `SELECT team_id,user_id,xmin::text||':'||ctid::text AS revision FROM org_sync_memberships
       WHERE tenant_id=$1 AND provider=$2 ORDER BY team_id,user_id FOR UPDATE`,
      [input.tenantId, input.provider]
    );
    const entries: ReplacementEntry[] = [];
    for (const row of owned.rows) {
      if (desired.has(`${row.team_id}:${row.user_id}`)) continue;
      const team = await client.query(
        'SELECT 1 FROM teams WHERE id=$1 AND tenant_id=$2 AND deleted=false FOR UPDATE',
        [row.team_id, input.tenantId]
      );
      const member = await client.query(
        'SELECT 1 FROM identity_users WHERE id=$1 AND tenant_id=$2 FOR UPDATE',
        [row.user_id, input.tenantId]
      );
      if (!team.rowCount || !member.rowCount)
        throw new OrgSyncError(
          'org_membership_conflict',
          'Source membership no longer belongs to this organization',
          409
        );
      const current = await client.query<{ revision: string }>(
        "SELECT xmin::text||':'||ctid::text AS revision FROM team_members WHERE team_id=$1 AND user_id=$2 FOR UPDATE",
        [row.team_id, row.user_id]
      );
      const others = await client.query<{ revision: string }>(
        "SELECT provider||':'||xmin::text||':'||ctid::text AS revision FROM org_sync_memberships WHERE tenant_id=$1 AND provider<>$2 AND team_id=$3 AND user_id=$4 ORDER BY provider FOR UPDATE",
        [input.tenantId, input.provider, row.team_id, row.user_id]
      );
      entries.push([
        row.team_id,
        row.user_id,
        row.revision,
        current.rows[0]?.revision ?? null,
        others.rows.map((other) => other.revision)
      ]);
    }
    return { version: 1, entries };
  }

  private teamConflict(): never {
    throw new OrgSyncError(
      'target_team_conflict',
      'Organization team destination changed or is invalid; review the directory before retrying',
      409
    );
  }

  private async verifyTeams(
    client: PoolClient,
    input: OrgSyncInput,
    destinations: ReadonlyMap<string, { name: string; parent_team_id: string | null }>,
    mappings: ReadonlyMap<string, string>
  ) {
    if (!destinations.size) return;
    // UNION bounds traversal even for legacy cycles. Lock the original rows,
    // including ancestors, through COMMIT; never repair or replace their IDs.
    const result = await client.query<{
      id: string;
      tenant_id: string;
      name: string;
      parent_team_id: string | null;
      deleted: boolean;
    }>(
      `WITH RECURSIVE hierarchy(id) AS (
         SELECT id FROM teams WHERE id=ANY($1)
         UNION
         SELECT t.parent_team_id FROM teams t JOIN hierarchy h ON t.id=h.id
         WHERE t.parent_team_id IS NOT NULL
       )
       SELECT t.id,t.tenant_id,t.name,t.parent_team_id,t.deleted
       FROM teams t JOIN hierarchy h ON t.id=h.id ORDER BY t.id FOR UPDATE OF t`,
      [[...destinations.keys()]]
    );
    const rows = new Map(result.rows.map((row) => [row.id, row]));
    const verified = new Set<string>();
    for (const [id, expected] of destinations) {
      const row = rows.get(id);
      if (!row || row.name !== expected.name || row.parent_team_id !== expected.parent_team_id)
        this.teamConflict();
      const path = new Set<string>();
      let current: string | null = id;
      while (current !== null && !verified.has(current)) {
        const ancestor = rows.get(current);
        if (
          !ancestor ||
          ancestor.deleted ||
          ancestor.tenant_id !== input.tenantId ||
          path.has(current)
        )
          this.teamConflict();
        path.add(current);
        current = ancestor.parent_team_id;
      }
      for (const ancestor of path) verified.add(ancestor);
    }
    if (mappings.size) {
      const current = await client.query<{ external_id: string; team_id: string }>(
        'SELECT external_id,team_id FROM org_sync_teams WHERE tenant_id=$1 AND provider=$2 AND external_id=ANY($3) FOR UPDATE',
        [input.tenantId, input.provider, [...mappings.keys()]]
      );
      if (
        current.rows.length !== mappings.size ||
        current.rows.some((row) => mappings.get(row.external_id) !== row.team_id)
      )
        this.teamConflict();
    }
  }

  private sourceProof(input: OrgSyncInput, snapshot: OrgSnapshot): OrgSyncSourceProof {
    const proof = parseOrgSyncSourceProof(snapshot.sourceProof);
    if (
      !proof ||
      proof.tenantId !== input.tenantId ||
      proof.provider !== input.provider ||
      proof.externalOrgId !== snapshot.externalOrgId ||
      proof.loginHostname !== (input.loginHostname ?? '')
    )
      throw new OrgSyncError(
        'source_preview_required',
        '目录来源证明缺失或已变化，请重新预览。',
        409
      );
    return proof;
  }

  private async verifySourceTime(client: PoolClient, proof: OrgSyncSourceProof) {
    const current = await client.query(
      'SELECT 1 WHERE clock_timestamp() >= $1::timestamptz AND clock_timestamp() < $2::timestamptz',
      [proof.observedAt, proof.expiresAt]
    );
    if (!current.rowCount)
      throw new OrgSyncError('source_preview_expired', '目录来源证明已过期，请重新预览。', 409);
  }

  private async verifySource(
    client: PoolClient,
    input: OrgSyncInput,
    proof: OrgSyncSourceProof,
    stage: 'preview' | 'apply'
  ) {
    if (!this.sourceAuthority)
      throw new OrgSyncError('org_source_authority_unavailable', '目录来源验证尚不可用。', 503);
    await this.verifySourceTime(client, proof);
    let active = true;
    const reader: OrgSyncSourceReader = {
      async query(sql, values) {
        if (!active)
          throw new OrgSyncError(
            'org_source_reader_closed',
            'Directory source verification ended',
            409
          );
        const result = await client.query(sql, values ? structuredClone(values) : undefined);
        if (!active)
          throw new OrgSyncError(
            'org_source_reader_closed',
            'Directory source verification ended',
            409
          );
        return result;
      }
    };
    try {
      await this.sourceAuthority.verify(reader, {
        input: Object.freeze(structuredClone(input)),
        proof,
        stage
      });
    } finally {
      active = false;
    }
    await this.verifySourceTime(client, proof);
  }

  private async emailMatch(db: Pool | PoolClient, tenantId: string, email: string) {
    const members = await db.query<{ id: string; status: string }>(
      'SELECT id,status FROM identity_users WHERE tenant_id=$1 AND lower(btrim(email))=$2',
      [tenantId, email]
    );
    const accounts = await db.query<{ id: string; status: string }>(
      `SELECT DISTINCT a.id,a.status FROM identity_accounts a WHERE a.id IN (
        SELECT account_id FROM identity_account_credentials WHERE email=$1
        UNION SELECT m.account_id FROM identity_account_memberships m JOIN identity_users u ON u.id=m.user_id
        WHERE lower(btrim(u.email))=$1 AND m.status='linked' AND u.id=a.owner_user_id)`,
      [email]
    );
    if (members.rows.length > 1 || accounts.rows.length > 1)
      throw new OrgSyncError(
        'org_email_conflict',
        '邮箱对应多个已有账号，需先核验归属，未创建重复账号。',
        409
      );
    if (
      members.rows.some((r) => r.status !== 'active') ||
      accounts.rows.some((r) => r.status !== 'active')
    )
      throw new OrgSyncError(
        'org_email_conflict',
        '邮箱对应账号已停用，不能通过同步恢复访问。',
        409
      );
    const accountId = accounts.rows[0]?.id;
    if (accountId) {
      const existing = await db.query<{ user_id: string; status: string }>(
        'SELECT user_id,status FROM identity_account_memberships WHERE account_id=$1 AND tenant_id=$2',
        [accountId, tenantId]
      );
      if (
        existing.rows.some(
          (r) => r.status !== 'linked' || (members.rows[0] && r.user_id !== members.rows[0].id)
        )
      )
        throw new OrgSyncError(
          'org_email_conflict',
          '已有企业成员关系与邮箱不一致，需核验后关联。',
          409
        );
      return { accountId, userId: existing.rows[0]?.user_id ?? members.rows[0]?.id };
    }
    return { accountId, userId: members.rows[0]?.id };
  }

  private validate(snapshot: OrgSnapshot) {
    if (
      !snapshot ||
      typeof snapshot.externalOrgId !== 'string' ||
      !snapshot.externalOrgId ||
      !Array.isArray(snapshot.departments) ||
      !Array.isArray(snapshot.users) ||
      snapshot.departments.length > 1000 ||
      snapshot.users.length > 10000
    )
      throw new OrgSyncError('invalid_snapshot', 'Organization snapshot is invalid or too large');
    if (
      snapshot.departments.filter((department) => department.representsOrganization).length > 1 ||
      snapshot.departments.some(
        (department) => department.representsOrganization && department.parentId !== null
      )
    )
      throw new OrgSyncError('invalid_snapshot', 'Invalid organization root');
    const ids = new Set(snapshot.departments.map((item) => item.id));
    const users = new Set<string>();
    const emails = new Set<string>();
    if (ids.size !== snapshot.departments.length)
      throw new OrgSyncError('invalid_snapshot', 'Duplicate department');
    for (const department of snapshot.departments) {
      if (
        typeof department.id !== 'string' ||
        !department.id ||
        typeof department.name !== 'string' ||
        !department.name.trim()
      )
        throw new OrgSyncError('invalid_snapshot', 'Invalid department');
      if (
        department.parentId !== null &&
        (typeof department.parentId !== 'string' || !ids.has(department.parentId))
      )
        throw new OrgSyncError('invalid_snapshot', 'Department parent outside snapshot');
      const seen = new Set<string>([department.id]);
      let parent = department.parentId;
      while (parent && ids.has(parent)) {
        if (seen.has(parent)) throw new OrgSyncError('invalid_snapshot', 'Department cycle');
        seen.add(parent);
        parent = snapshot.departments.find((item) => item.id === parent)!.parentId;
      }
    }
    for (const user of snapshot.users) {
      const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
      if (
        typeof user.id !== 'string' ||
        !user.id ||
        typeof user.name !== 'string' ||
        !user.name.trim() ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        users.has(user.id) ||
        emails.has(email) ||
        !Array.isArray(user.departmentIds) ||
        user.departmentIds.some((id) => !ids.has(id))
      )
        throw new OrgSyncError(
          'invalid_snapshot',
          'Users require unique identities/emails and valid departments'
        );
      users.add(user.id);
      emails.add(email);
    }
  }
}

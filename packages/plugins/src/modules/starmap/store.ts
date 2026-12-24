import { StarmapGroupError, type StarmapGroupScope } from '../../libraries/agent-groups.js';
export * from '../../libraries/agent-groups.js';
import type { StarmapAgentGroup, StarmapAgentMember } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { defineTable, type EngineValue, type StorageEngine } from '@keeco/storage/driver';

export const starmapAgentGroupsTable = defineTable({
  name: 'starmap_agent_groups',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_id: { type: 'text' },
    name: { type: 'text' },
    version: { type: 'integer' },
    member_ids: { type: 'json' }
  },
  indexes: [{ name: 'starmap_groups_owner_idx', columns: ['tenant_id', 'owner_id', 'id'] }]
});

const within = 'tenant_id=? AND owner_id=?';
const fields = 'id,name,version,member_ids';
const idsOf = (row: Record<string, EngineValue>): string[] => JSON.parse(String(row.member_ids));

function project(
  row: Record<string, EngineValue>,
  visible: ReadonlyMap<string, StarmapAgentMember>
): StarmapAgentGroup {
  return {
    id: String(row.id),
    name: String(row.name),
    version: Number(row.version),
    members: idsOf(row).flatMap((id) => {
      const member = visible.get(id);
      return member ? [member] : [];
    })
  };
}

function checkedMembers(ids: string[], visible: ReadonlyMap<string, StarmapAgentMember>) {
  if (ids.some((id) => !visible.has(id)))
    throw new StarmapGroupError(422, 'starmap_member_unavailable');
  return [...new Set(ids)];
}

export class StarmapAgentGroups {
  constructor(private readonly engine: StorageEngine) {}

  async list(
    scope: StarmapGroupScope,
    members: readonly StarmapAgentMember[]
  ): Promise<StarmapAgentGroup[]> {
    const visible = new Map(members.map((member) => [member.id, member]));
    const { rows } = await this.engine.query(
      `SELECT ${fields} FROM starmap_agent_groups WHERE ${within} ORDER BY id`,
      [scope.tenantId, scope.ownerId]
    );
    return rows.map((row) => project(row, visible));
  }

  async create(
    scope: StarmapGroupScope,
    input: { name: string; memberIds: string[] },
    members: readonly StarmapAgentMember[]
  ) {
    const visible = new Map(members.map((member) => [member.id, member]));
    const ids = checkedMembers(input.memberIds, visible);
    const { rows } = await this.engine.query(
      `INSERT INTO starmap_agent_groups (id,tenant_id,owner_id,name,version,member_ids)
       VALUES (?,?,?,?,1,?) RETURNING ${fields}`,
      [newEntityId(), scope.tenantId, scope.ownerId, input.name, JSON.stringify(ids)]
    );
    return project(rows[0]!, visible);
  }

  async update(
    scope: StarmapGroupScope,
    id: string,
    input: {
      name: string;
      memberIds: string[];
      version: number;
      previousMemberIds?: string[] | undefined;
    },
    members: readonly StarmapAgentMember[]
  ) {
    const visible = new Map(members.map((member) => [member.id, member]));
    const selected = checkedMembers(input.memberIds, visible);
    const key = [scope.tenantId, scope.ownerId, id];
    return this.engine.transact(async (tx) => {
      const row = (
        await tx.query(`SELECT member_ids FROM starmap_agent_groups WHERE ${within} AND id=?`, key)
      ).rows[0];
      if (!row) throw new StarmapGroupError(404, 'starmap_group_not_found');
      // Editing a partial projection preserves the members the editor cannot currently see.
      const previous = input.previousMemberIds ? new Set(input.previousMemberIds) : undefined;
      const preserve = idsOf(row).filter(
        (memberId) => !visible.has(memberId) || (previous && !previous.has(memberId))
      );
      const ids = [...new Set([...selected, ...preserve])];
      const result = await tx.query(
        `UPDATE starmap_agent_groups SET name=?,member_ids=?,version=version+1
         WHERE ${within} AND id=? AND version=? RETURNING ${fields}`,
        [input.name, JSON.stringify(ids), ...key, input.version]
      );
      if (!result.rows[0]) throw new StarmapGroupError(409, 'starmap_group_changed');
      return project(result.rows[0], visible);
    });
  }

  async remove(scope: StarmapGroupScope, id: string, version: number) {
    const key = [scope.tenantId, scope.ownerId, id];
    const { rows } = await this.engine.query(
      `DELETE FROM starmap_agent_groups WHERE ${within} AND id=? AND version=? RETURNING id`,
      [...key, version]
    );
    if (!rows.length) {
      const found = await this.engine.query(
        `SELECT id FROM starmap_agent_groups WHERE ${within} AND id=?`,
        key
      );
      throw found.rows.length
        ? new StarmapGroupError(409, 'starmap_group_changed')
        : new StarmapGroupError(404, 'starmap_group_not_found');
    }
  }
}

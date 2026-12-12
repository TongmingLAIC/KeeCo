import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { isEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { applyStarmapSchema } from '@keeco/local-schema';
import { StarmapAgentGroups, starmapLocalScope } from '@keeco/plugins/starmap/store';
import { registerStarmapGroupRoutes } from '../apps/api/src/starmap-agent-groups.js';

it('projects live group membership and fences edits to the host owner and observed version', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-starmap-groups-'));
  const db = await SqliteDatabase.open(join(dir, 'host.sqlite'));
  const app = Fastify();
  try {
    await applyStarmapSchema(db);
    const groups = new StarmapAgentGroups(sqliteEngine(db));
    let scope = starmapLocalScope('tenant', 'first');
    const available = [
      { id: 'agent:a', name: '研究' },
      { id: 'protocol:b', name: '写作' },
      { id: 'installation:c', name: '审阅' }
    ];
    let visible = [...available];
    let canManage = true;
    registerStarmapGroupRoutes(
      app,
      () => groups,
      async () => ({
        scope,
        canManage,
        members: async () => visible
      })
    );
    const path = '/api/v1/starmap/agent-groups';
    const created = await app.inject({
      method: 'POST',
      url: path,
      payload: { name: '研究组', memberIds: available.map(({ id }) => id) }
    });
    expect(created.statusCode).toBe(200);
    const { group } = created.json();
    expect(isEntityId(group.id)).toBe(true);
    const url = path + '/' + group.id;
    visible = available.slice(0, 1);
    expect((await app.inject(path)).json().groups[0].members).toEqual(visible);
    canManage = false;
    const edit = { name: '编辑组', memberIds: [], version: 1, previousMemberIds: ['agent:a'] };
    expect((await app.inject({ method: 'PATCH', url, payload: edit })).statusCode).toBe(403);
    canManage = true;
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url,
          payload: { ...edit, memberIds: ['protocol:b'] }
        })
      ).statusCode
    ).toBe(422);
    visible = available.slice(0, 2);
    expect((await app.inject({ method: 'PATCH', url, payload: edit })).json().group).toEqual({
      id: group.id,
      name: '编辑组',
      version: 2,
      members: [available[1]]
    });
    visible = available;
    expect((await app.inject(path)).json().groups[0].members).toEqual(available.slice(1));
    expect((await app.inject({ method: 'PATCH', url, payload: edit })).statusCode).toBe(409);
    scope = starmapLocalScope('tenant', 'second');
    expect((await app.inject(path)).json().groups).toEqual([]);
    const remove = { method: 'POST' as const, url: url + '/remove', payload: { version: 2 } };
    expect((await app.inject(remove)).statusCode).toBe(404);
    scope = starmapLocalScope('tenant', 'first');
    expect((await app.inject(remove)).statusCode).toBe(204);
    expect((await app.inject(path)).json().groups).toEqual([]);
  } finally {
    await app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

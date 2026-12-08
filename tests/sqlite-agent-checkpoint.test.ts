import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { deflateRawSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  AgentAuthoringService,
  InMemoryAgentPlatformStore,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';

it('keeps the previous checkpoint when staging its replacement is interrupted, then moves it on reopen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-checkpoint-'));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const memory = new InMemoryAgentPlatformStore();
    const author = new AgentAuthoringService(memory);
    const tenantId = newEntityId(),
      actor = newEntityId();
    const { agent } = await author.createAgent({ tenantId, actor, name: 'Checkpoint fixture' });
    const maps = memory.snapshot();
    // Incompressible leftover state forces more than one staged chunk.
    (maps['runtimePackageDrafts'] as Map<string, unknown>).set(
      'legacy',
      randomBytes(400_000).toString('base64')
    );
    await openSqliteAgentPlatformStore(db);
    const legacyId = newEntityId();
    const encoded = deflateRawSync(serialize({ schema: 12, maps })).toString('base64');
    for (let offset = 0, ordinal = 0; offset < encoded.length; offset += 256 * 1024, ordinal++)
      await db.query('INSERT INTO agent_platform_state_chunks VALUES(?,?,?)', [
        legacyId,
        ordinal,
        encoded.slice(offset, offset + 256 * 1024)
      ]);
    await db.query('INSERT INTO agent_platform_state VALUES(1,1,?)', [`ref:${legacyId}`]);

    const query = db.query.bind(db);
    let chunks = 0;
    vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
      if (sql.startsWith('INSERT INTO agent_platform_state_chunks') && ++chunks === 2)
        throw new Error('isolated staging interruption');
      return query(sql, params);
    });
    await expect(openSqliteAgentPlatformStore(db)).rejects.toThrow('isolated staging interruption');
    vi.restoreAllMocks();
    expect((await db.query('SELECT state FROM agent_platform_state')).rows).toEqual([
      { state: `ref:${legacyId}` }
    ]);
    expect(Number((await db.query('SELECT count(*) AS n FROM agents')).rows[0]!['n'])).toBe(0);

    await db.close();
    db = await SqliteDatabase.open(path);
    const store = await openSqliteAgentPlatformStore(db);
    expect(await store.getAgent(tenantId, agent.id)).toMatchObject({ id: agent.id });
    expect((await store.getDraft(tenantId, agent.id))?.version).toBe(1);
    expect(
      Number(
        (
          await db.query(
            'SELECT count(*) AS n FROM agent_platform_state_chunks WHERE snapshot_id=?',
            [legacyId]
          )
        ).rows[0]!['n']
      )
    ).toBe(0);
  } finally {
    vi.restoreAllMocks();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

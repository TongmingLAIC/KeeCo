import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { PgRunStore } from '@keeco/agent-runtime';
import { dispatched, principal } from './helpers/run-connection-binding.js';
import { SessionItemProjection, pgSessionStore } from '@keeco/session';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const test = existsSync('.local/test-database.yaml') ? it : it.skip;
test('PostgreSQL attention filtering and cursor use isolated persisted records', async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Isolated test database required');
  const schema = `session_attention_${randomBytes(6).toString('hex')}`;
  const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  try {
    await migrate(pool, resolve('migrations'), schema);
    const store = pgSessionStore(pool);
    const tenantId = principal.tenantId,
      ownerId = principal.subject.id;
    const scope = { tenantId, workspaceId: 'default' };
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const sessionId = newEntityId();
      ids.push(sessionId);
      await store.createSession({
        ...scope,
        sessionId,
        ownerId,
        ownerType: 'human',
        title: 'Pending',
        now: new Date()
      });
      const eventId = newEntityId();
      await store.appendEvents(scope, sessionId, [
        {
          eventId,
          itemId: newEntityId(),
          type: 'question.asked',
          source: { kind: 'session', id: sessionId, eventId },
          actor: { type: 'human', id: ownerId },
          payload: { question: 'Pending' },
          occurredAt: new Date()
        }
      ]);
    }
    const first = await store.listSessions(scope, ownerId, {
      attentionOnly: true,
      sessionIds: ids,
      limit: 2
    });
    expect(first.sessions).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const second = await store.listSessions(scope, ownerId, {
      attentionOnly: true,
      sessionIds: ids,
      limit: 2,
      cursor: first.nextCursor!
    });
    expect(second.sessions).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const projection = new SessionItemProjection({ store });
    for (const id of ids) {
      await projection.advance(scope, id);
      const items = await store.listItems(scope, id, { attentionOnly: true });
      expect(items).toHaveLength(1);
      expect(items[0]?.kind).toBe('question');
    }
    expect(
      (await store.listSessions(scope, ownerId, { attentionOnly: true })).sessions
    ).toHaveLength(3);
    expect(
      (await store.listSessions(scope, newEntityId(), { attentionOnly: true, sessionIds: ids }))
        .sessions
    ).toEqual([]);
    expect(
      (await store.listSessions(scope, ownerId, { attentionOnly: true, sessionIds: [] })).sessions
    ).toEqual([]);
    const onlyConnection = newEntityId();
    await store.createSession({
      ...scope,
      sessionId: onlyConnection,
      ownerId,
      ownerType: 'human',
      title: 'Child connection',
      now: new Date()
    });
    const running = await dispatched(new PgRunStore(pool));
    await pool.query(
      "UPDATE agent_runs SET session_id=$1,run_role='child',parent_run_id=$2 WHERE id=$3",
      [onlyConnection, newEntityId(), running.run.id]
    );
    expect(
      (
        await store.listSessions(scope, ownerId, {
          attentionOnly: true,
          sessionIds: [onlyConnection]
        })
      ).sessions.map((row) => row.id)
    ).toEqual([onlyConnection]);
    expect(
      (
        await store.listSessions(scope, newEntityId(), {
          attentionOnly: true,
          sessionIds: [onlyConnection]
        })
      ).sessions
    ).toEqual([]);
  } finally {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 120_000);

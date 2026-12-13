import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqlSessionPersistence, exclusiveFileSessionPersistence } from '@keeco/plugin-platform';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionSeq,
  SessionOwnershipLostError,
  type SessionEvent
} from '@keeco/harness/runtime/session';

it('replays only identical committed SQLite log events after acknowledgement loss and rejects an obsolete writer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-commit-ack-'));
  const database = await SqliteDatabase.open(join(directory, 'isolated.db'));
  const context = new Context();
  try {
    const persistence = new SqlSessionPersistence(
      context,
      exclusiveFileSessionPersistence(database)
    );
    await persistence.initialize();
    const id = SessionId(newEntityId());
    const handle = await persistence.create({
      id,
      version: SESSION_FORMAT_VERSION,
      createdAt: Date.now(),
      isSeeded: false
    });
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      {
        type: 'turn/end',
        seq: SessionSeq(1),
        time: 2,
        data: { turn: 1, reason: { kind: 'completed' } }
      }
    ];
    const transaction = database.transaction.bind(database);
    const spy = vi.spyOn(database, 'transaction').mockImplementationOnce(async (statements) => {
      const result = await transaction(statements);
      throw Object.assign(new Error('SQLite commit acknowledgement lost'), {
        code: 'ECONNRESET',
        result
      });
    });
    await expect(handle.append(events.slice(0, 1))).rejects.toThrow('acknowledgement lost');
    spy.mockRestore();
    await handle.append(events);
    await handle.append(events);
    expect((await handle.read()).events).toEqual(events);
    await expect(handle.append([{ ...events[0]!, time: 99 }])).rejects.toThrow(
      'session_append_replay_conflict'
    );
    await database.query(
      'UPDATE agent_session_logs SET writer_fence=? WHERE runtime_session_id=?',
      [newEntityId(), id]
    );
    await expect(handle.append(events)).rejects.toBeInstanceOf(SessionOwnershipLostError);
    expect((await handle.read()).events).toEqual(events);
    await handle.close();
    const reopened = await persistence.open(id, 'read');
    expect((await reopened.read()).events).toEqual(events);
    await reopened.close();
  } finally {
    await context.fiber.dispose();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

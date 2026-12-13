import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteDelegationCommands } from '@keeco/session';

it('gives one delegation id per command key for the life of the database', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-delegation-commands-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  try {
    const commands = await openSqliteDelegationCommands(db);
    const first = await commands.resolve('t1', 's1', 'call-1');
    expect(await commands.resolve('t1', 's1', 'call-1')).toBe(first);
    expect(await commands.resolve('t1', 's1', 'call-2')).not.toBe(first);
    expect(await commands.resolve('t1', 's2', 'call-1')).not.toBe(first);
    expect(await (await openSqliteDelegationCommands(db)).resolve('t1', 's1', 'call-1')).toBe(
      first
    );
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

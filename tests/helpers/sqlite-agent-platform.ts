import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { SqlAgentPlatformStore, openSqliteAgentPlatformStore } from '@keeco/agent-platform';

/** An Agent platform store over a throwaway SQLite file that `cleanup` removes. */
export async function openThrowawaySqliteAgentPlatform(
  cleanup: (() => Promise<unknown>)[]
): Promise<SqlAgentPlatformStore> {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-platform-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'agent-platform.sqlite'));
  cleanup.push(() => db.close());
  return openSqliteAgentPlatformStore(db);
}

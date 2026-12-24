import type { SqliteDatabase, StorageEngine } from '@keeco/storage';
import type { AgentGroupStore } from '../../libraries/agent-groups.js';

export interface AgentGroupProvider {
  open(engine: StorageEngine): AgentGroupStore;
  openLocal(database: SqliteDatabase, engine: StorageEngine): Promise<AgentGroupStore>;
}

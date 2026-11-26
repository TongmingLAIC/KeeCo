import type { SqliteDatabase } from '@keeco/storage';
import {
  dataCollections,
  type DataCollectionTool,
  type DataInvocation,
  type UnifiedDataStore,
  syncDataDirectory,
  DataSemanticIndex,
  DataPublications
} from '@keeco/plugins/data';
import type { localDataResources } from './resources.js';

/** Repository operations supplied to the dispatcher, without a database connection or SQL API. */
export interface DataToolStorage {
  collections(
    invocation: DataInvocation,
    tool: DataCollectionTool,
    args: Record<string, unknown>
  ): ReturnType<typeof dataCollections>;
  syncDirectory(
    invocation: DataInvocation,
    args: Record<string, unknown>
  ): ReturnType<typeof syncDataDirectory>;
  semanticIndex(): ReturnType<typeof DataSemanticIndex.open>;
  publications(
    archives?: Parameters<typeof DataPublications.open>[2]
  ): ReturnType<typeof DataPublications.open>;
}

/** Trusted built-in composition only. The host supplies its invocation-scoped, commit-guarded connection. */
export function createDataToolStorage(
  database: SqliteDatabase,
  data: UnifiedDataStore,
  projectFiles: ReturnType<typeof localDataResources>['projectFiles']
): DataToolStorage {
  return {
    collections: (invocation, tool, args) =>
      dataCollections(database, data.authority, invocation, tool, args),
    syncDirectory: (invocation, args) => {
      if (!projectFiles) throw new Error('data_project_files_unavailable');
      return syncDataDirectory(database, data, projectFiles, invocation, args);
    },
    semanticIndex: () => DataSemanticIndex.open(database),
    publications: (archives) => DataPublications.open(database, data, archives)
  };
}

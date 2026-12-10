import type { StorageEngine } from '@keeco/storage';
import {
  EmbeddedKnowledgeEngine,
  FakeKnowledgeEngine,
  RagflowKnowledgeEngine,
  type KnowledgeEngineAdapter,
  type KnowledgeRepository
} from '@keeco/knowledge';
import type { KnowledgeConfig } from './config.js';
import { SqlKnowledgeRepository } from './sql-repository.js';

/**
 * An unset `knowledge` configuration is degraded mode (the service keeps its
 * repository but no engine, so retrieval reports `index_unavailable`); an
 * unknown engine is rejected by the configuration schema before reaching here.
 */
export function knowledgeEngine(
  engine: StorageEngine,
  config: KnowledgeConfig | null
): KnowledgeEngineAdapter | null {
  if (!config) return null;
  switch (config.engine) {
    case 'embedded':
      return new EmbeddedKnowledgeEngine(engine);
    case 'fake':
      return new FakeKnowledgeEngine();
    case 'ragflow':
      return new RagflowKnowledgeEngine({
        baseUrl: config.ragflow!.baseUrl,
        apiKey: config.ragflow!.apiKey,
        timeoutMs: config.ragflow!.timeoutMs
      });
  }
}

export function knowledgeRepository(engine: StorageEngine): KnowledgeRepository {
  return new SqlKnowledgeRepository(engine);
}

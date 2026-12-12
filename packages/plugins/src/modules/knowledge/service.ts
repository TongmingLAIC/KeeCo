import type { StorageEngine } from '@keeco/storage';
import { KnowledgeService } from '@keeco/knowledge';
import { knowledgeEngine, knowledgeRepository } from './repository.js';
import type { KnowledgeConfig } from './config.js';

/**
 * The module-owned construction path. A host without configuration still gets a service whose
 * engine is null (retrieval degrades honestly instead of disappearing).
 */
export function createKnowledgeService(
  engine: StorageEngine,
  config: KnowledgeConfig | null
): KnowledgeService {
  return new KnowledgeService(knowledgeRepository(engine), knowledgeEngine(engine, config));
}

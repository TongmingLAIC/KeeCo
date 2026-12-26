/**
 * @keeco/knowledge (P16 batches 3+4): knowledge-base domain, persistence
 * ports with an in-memory adapter, the use-case service, and the
 * engine adapters (embedded/ragflow/fake) ported from the legacy Go
 * `knowledge` module. The lifecycle poller runs from the composition root.
 */
export * from './types.js';
export { knowledgeActorHasPermission, KNOWLEDGE_PERM_CONTENT_MANAGE } from './ports.js';
export type {
  CreateKnowledgeBaseCommand,
  CreateKnowledgeDocumentCommand,
  KnowledgeActor,
  KnowledgeChunk,
  KnowledgeChunkContent,
  KnowledgeChunkRef,
  KnowledgeDatasetSpec,
  KnowledgeDocumentContent,
  KnowledgeEngineAdapter,
  KnowledgeEngineChunk,
  KnowledgeEngineDatasetRef,
  KnowledgeEngineDocumentRef,
  KnowledgeEngineDocumentStatus,
  KnowledgeListScope,
  KnowledgeRepository,
  KnowledgeRetrievalHit,
  KnowledgeRetrievalQuery,
  KnowledgeWorkflowUsage,
  PendingKnowledgeDocument,
  UpdateKnowledgeBaseCommand,
  UpdateKnowledgeDocumentProgressCommand
} from './ports.js';
export { InMemoryKnowledgeRepository, newKnowledgeId } from './memory.js';
export { KnowledgeService } from './service.js';
export {
  EmbeddedKnowledgeEngine,
  lexicalScore,
  lexicalTerms,
  splitContent
} from './embedded-engine.js';
export { FakeKnowledgeEngine } from './fake-engine.js';
export { DEFAULT_RAGFLOW_MAX_RESPONSE_BYTES, RagflowKnowledgeEngine } from './ragflow-engine.js';
export type { RagflowConfig } from './ragflow-engine.js';

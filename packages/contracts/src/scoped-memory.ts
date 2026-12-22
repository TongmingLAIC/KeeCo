import { z } from 'zod';

export const memoryScopeSchema = z.enum(['global', 'team', 'personal', 'agent', 'project']);
export type MemoryScope = z.infer<typeof memoryScopeSchema>;
export const memoryScopeRefSchema = z.object({ kind: memoryScopeSchema, id: z.string().min(1) });
export type MemoryScopeRef = z.infer<typeof memoryScopeRefSchema>;
export const scopedMemoryRecordSchema = z.object({
  id: z.string(),
  scope: memoryScopeRefSchema,
  title: z.string(),
  body: z.string().nullable(),
  revision: z.number().int().positive(),
  enabled: z.boolean(),
  private: z.boolean(),
  deleted: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ScopedMemoryRecord = z.infer<typeof scopedMemoryRecordSchema>;
export const memoryScopeViewSchema = memoryScopeRefSchema.extend({
  label: z.string(),
  writable: z.boolean()
});
export type MemoryScopeView = z.infer<typeof memoryScopeViewSchema>;

export const memoryEntryKindSchema = z.enum([
  'fact',
  'preference',
  'decision',
  'workflow',
  'summary',
  'experience',
  'skill'
]);
const memoryEntryContent = z.object({
  kind: memoryEntryKindSchema,
  text: z.string().trim().min(1).max(8000)
});
const memoryEntryVersion = z.object({
  id: z.uuidv7(),
  revision: z.number().int().positive()
});
export const personalMemoryEntrySchema = memoryEntryVersion
  .extend(memoryEntryContent.shape)
  .extend({
    sourceSessionId: z.string().min(1).nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
  });
export type PersonalMemoryEntry = z.infer<typeof personalMemoryEntrySchema>;

const memoryEntryTarget = { id: z.uuidv7(), expectedRevision: z.number().int().positive() };
export const memoryEntryChangeSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('create'), ...memoryEntryContent.shape }),
  z.strictObject({
    operation: z.literal('correct'),
    ...memoryEntryTarget,
    ...memoryEntryContent.shape
  }),
  z.strictObject({ operation: z.literal('revoke'), ...memoryEntryTarget })
]);
export type MemoryEntryChange = z.infer<typeof memoryEntryChangeSchema>;
export const personalMemoryEntryCommandSchema = z.strictObject({
  commandId: z.string().min(1).max(256),
  change: memoryEntryChangeSchema
});
export type PersonalMemoryEntryCommand = z.infer<typeof personalMemoryEntryCommandSchema>;
export const memoryEntryReceiptSchema = memoryEntryVersion.extend({ replayed: z.boolean() });

export const saveScopedMemorySchema = z.strictObject({
  commandId: z.string().min(1).max(256),
  id: z.string().min(1).max(256).optional(),
  /** Compatibility with older callers; current-content writes need no revision. */
  expectedRevision: z.number().int().nonnegative().optional(),
  scope: memoryScopeRefSchema,
  title: z.string().trim().min(1).max(200),
  body: z.string().max(1_000_000),
  enabled: z.boolean().default(true),
  private: z.boolean().default(false)
});
export type SaveScopedMemory = z.infer<typeof saveScopedMemorySchema>;
export const deleteScopedMemorySchema = z.strictObject({
  commandId: z.string().min(1).max(256),
  id: z.string().min(1).max(256).optional(),
  expectedRevision: z.number().int().positive().optional(),
  scope: memoryScopeRefSchema
});
export type DeleteScopedMemory = z.infer<typeof deleteScopedMemorySchema>;

/** Memory content is one current Markdown document. */
export const memoryTextSchema = z.strictObject({ text: z.string().max(1_000_000) });
/**
 * The largest JSON body a memory document route accepts. The text is at most
 * 1,000,000 UTF-16 units; a control character among them takes six bytes once
 * escaped, and the document around it a few hundred.
 */
export const MEMORY_DOCUMENT_BODY_LIMIT = 6_200_000;
export const projectMemoryViewSchema = z.object({
  memory: memoryTextSchema,
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  updatedAt: z.string().nullable()
});
export type ProjectMemoryView = z.infer<typeof projectMemoryViewSchema>;
export const saveProjectMemorySchema = z.strictObject({
  commandId: z.string().min(1).max(256),
  /** Compatibility with older callers; current-content writes need no revision. */
  expectedRevision: z.number().int().nonnegative().optional(),
  memory: memoryTextSchema,
  enabled: z.boolean().default(true)
});
export type SaveProjectMemory = z.infer<typeof saveProjectMemorySchema>;

/** The same Markdown document contract for all five memory scopes. */
export const memoryDocumentViewSchema = projectMemoryViewSchema.extend({
  private: z.boolean().default(false)
});
export type MemoryDocumentView = z.infer<typeof memoryDocumentViewSchema>;
export const saveMemoryDocumentSchema = saveProjectMemorySchema.extend({
  scope: memoryScopeRefSchema,
  private: z.boolean().optional()
});
export type SaveMemoryDocument = z.infer<typeof saveMemoryDocumentSchema>;
export const memoryDocumentHistorySchema = z.object({
  revision: z.number().int().positive(),
  memory: memoryTextSchema,
  enabled: z.boolean(),
  updatedAt: z.string(),
  commandId: z.string().nullable(),
  erased: z.boolean()
});
export type MemoryDocumentHistory = z.infer<typeof memoryDocumentHistorySchema>;
export const memoryDocumentHistoryIndexItemSchema = memoryDocumentHistorySchema.omit({
  memory: true
});
export type MemoryDocumentHistoryIndexItem = z.infer<typeof memoryDocumentHistoryIndexItemSchema>;
export const memoryDocumentHistoryIndexSchema = z.object({
  items: z.array(memoryDocumentHistoryIndexItemSchema),
  nextBeforeRevision: z.number().int().positive().nullable()
});
export type MemoryDocumentHistoryIndex = z.infer<typeof memoryDocumentHistoryIndexSchema>;
export const memoryOrganizationSchema = z.object({
  base: memoryDocumentViewSchema,
  proposed: memoryTextSchema,
  strategy: z.object({ id: z.string(), version: z.string() }),
  changed: z.boolean()
});

export const memoryRecallPreviewSchema = z.strictObject({
  query: z.string().max(8192),
  scopes: z.array(memoryScopeRefSchema).min(1).max(32),
  maxBytes: z.number().int().min(1).max(1_000_000).default(16384)
});
export type MemoryRecallPreviewInput = z.infer<typeof memoryRecallPreviewSchema>;

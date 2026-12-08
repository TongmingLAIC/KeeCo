import { z } from 'zod';
import {
  memoryScopeViewSchema,
  memoryDocumentViewSchema,
  memoryDocumentHistorySchema,
  memoryDocumentHistoryIndexSchema,
  memoryOrganizationSchema,
  personalMemoryEntrySchema,
  memoryEntryReceiptSchema,
  type MemoryScopeRef,
  type PersonalMemoryEntryCommand,
  type SaveMemoryDocument
} from '@keeco/contracts';
import { apiCommand, apiQuery, type RequestOptions } from '@keeco/shared/api/client';

export const scopedMemoryApi = {
  entries: async (options?: Pick<RequestOptions, 'signal'>) =>
    z
      .object({ entries: z.array(personalMemoryEntrySchema) })
      .parse(await apiQuery('/api/v1/memory/entries', options)).entries,
  writeEntry: async (input: PersonalMemoryEntryCommand) =>
    memoryEntryReceiptSchema.parse(await apiCommand('/api/v1/memory/entries', input)),
  historyIndex: async (
    scope: MemoryScopeRef,
    page: { beforeRevision?: number; limit?: number } = {},
    options?: Pick<RequestOptions, 'signal'>
  ) =>
    memoryDocumentHistoryIndexSchema.parse(
      await apiQuery('/api/v1/memory/document/history/index', {
        query: { kind: scope.kind, id: scope.id, ...page },
        ...options
      })
    ),
  historyVersion: async (
    scope: MemoryScopeRef,
    revision: number,
    options?: Pick<RequestOptions, 'signal'>
  ) =>
    z.object({ version: memoryDocumentHistorySchema }).parse(
      await apiQuery('/api/v1/memory/document/history/version', {
        query: { kind: scope.kind, id: scope.id, revision },
        ...options
      })
    ).version,
  history: async (scope: MemoryScopeRef, options?: Pick<RequestOptions, 'signal'>) =>
    z
      .object({ history: z.array(memoryDocumentHistorySchema) })
      .parse(await apiQuery('/api/v1/memory/document/history', { query: scope, ...options }))
      .history,
  organize: async (scope: MemoryScopeRef, options?: Pick<RequestOptions, 'signal'>) =>
    memoryOrganizationSchema.parse(
      await apiCommand('/api/v1/memory/document/organize', scope, options)
    ),
  scopes: async (options?: Pick<RequestOptions, 'signal'>) =>
    z
      .object({ scopes: z.array(memoryScopeViewSchema) })
      .parse(await apiQuery('/api/v1/memory/scopes', options)).scopes,
  read: async (scope: MemoryScopeRef, options?: Pick<RequestOptions, 'signal'>) =>
    memoryDocumentViewSchema.parse(
      await apiQuery('/api/v1/memory/document', { query: scope, ...options })
    ),
  save: async (input: SaveMemoryDocument, options?: Pick<RequestOptions, 'signal'>) =>
    z
      .object({ revision: z.number(), replayed: z.boolean() })
      .parse(await apiCommand('/api/v1/memory/document', input, options))
};

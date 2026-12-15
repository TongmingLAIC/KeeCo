import { z } from 'zod';
import {
  deleteScopedMemorySchema,
  memoryRecallPreviewSchema,
  memoryScopeRefSchema,
  saveMemoryDocumentSchema,
  type DeleteScopedMemory,
  type MemoryDocumentView,
  type MemoryScopeRef,
  type SaveMemoryDocument
} from '@keeco/contracts';
import { RouteError, type HostRoute, type HostRouteInput } from '@keeco/contracts/host-route';
import type { ContextPolicyService } from '@keeco/harness';
import { CoreMemoryError } from '@keeco/memory/portable';
import { previewMemoryRecall } from './recall-preview.js';

/** The caller's memory, already bound to the caller's authenticated identity. */
export interface MemoryRoutePort {
  scopes(): Promise<unknown>;
  document(scope: MemoryScopeRef): Promise<MemoryDocumentView>;
  saveDocument(input: SaveMemoryDocument): Promise<unknown>;
  forget(input: DeleteScopedMemory): Promise<unknown>;
  history(scope: MemoryScopeRef): Promise<unknown>;
  historyIndex(
    scope: MemoryScopeRef,
    page: { beforeRevision?: number; limit?: number }
  ): Promise<unknown>;
  historyVersion(scope: MemoryScopeRef, revision: number): Promise<unknown>;
}

export interface MemoryRouteContext {
  readonly memory: MemoryRoutePort;
  /** The active selection policy, absent while the host has none. */
  selection(): Pick<ContextPolicyService, 'select'> | undefined;
}

export const memoryUnavailable = () =>
  new RouteError(503, 'memory_unavailable', '记忆插件已停用或暂不可用。');

function refusal(error: unknown): unknown {
  if (error instanceof Error && error.message === 'core_memory_closed') return memoryUnavailable();
  if (error instanceof z.ZodError) return new RouteError(400, 'memory_invalid', '请检查记忆内容。');
  if (!(error instanceof CoreMemoryError)) return error;
  const status = error.code === 'memory_denied' ? 403 : error.code === 'memory_invalid' ? 400 : 409;
  return new RouteError(
    status,
    error.code,
    status === 403
      ? '当前没有此范围的权限。'
      : error.code === 'memory_duplicate'
        ? '已有相同的记忆条目。'
        : '记忆已发生变化，请刷新后重试。'
  );
}

type Route = HostRoute<MemoryRouteContext>;
const guarded =
  (handler: (ctx: MemoryRouteContext, input: HostRouteInput) => Promise<unknown>) =>
  async (ctx: MemoryRouteContext, input: HostRouteInput) => {
    try {
      return await handler(ctx, input);
    } catch (error) {
      throw refusal(error);
    }
  };

export const memoryScopesRoute = {
  method: 'GET',
  path: '/api/v1/memory/scopes',
  operation: 'memory.scopes' as const,
  handler: guarded(async (ctx) => ({ scopes: await ctx.memory.scopes() }))
} satisfies Route;

export const memoryDocumentRoute = {
  method: 'GET',
  path: '/api/v1/memory/document',
  operation: 'memory.document.get' as const,
  handler: guarded((ctx, { query }) => ctx.memory.document(memoryScopeRefSchema.parse(query)))
} satisfies Route;

export const saveMemoryDocumentRoute = {
  method: 'POST',
  path: '/api/v1/memory/document',
  operation: 'memory.document.save' as const,
  // One Markdown document of the memory text limit; the host default is a form's size.
  bodyLimit: 4_100_000,
  handler: guarded((ctx, { body }) => ctx.memory.saveDocument(saveMemoryDocumentSchema.parse(body)))
} satisfies Route;

export const memoryHistoryRoute = {
  method: 'GET',
  path: '/api/v1/memory/document/history',
  operation: 'memory.document.history' as const,
  handler: guarded(async (ctx, { query }) => ({
    history: await ctx.memory.history(memoryScopeRefSchema.parse(query))
  }))
} satisfies Route;

export const memoryHistoryIndexRoute = {
  method: 'GET',
  path: '/api/v1/memory/document/history/index',
  operation: 'memory.document.history.index' as const,
  handler: guarded((ctx, { query }) => {
    const { kind, id, ...page } = memoryScopeRefSchema
      .extend({
        beforeRevision: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().min(1).max(50).optional()
      })
      .strict()
      .parse(query);
    return ctx.memory.historyIndex(
      { kind, id },
      {
        ...(page.beforeRevision !== undefined ? { beforeRevision: page.beforeRevision } : {}),
        ...(page.limit !== undefined ? { limit: page.limit } : {})
      }
    );
  })
} satisfies Route;

export const memoryHistoryVersionRoute = {
  method: 'GET',
  path: '/api/v1/memory/document/history/version',
  operation: 'memory.document.history.version' as const,
  handler: guarded(async (ctx, { query }) => {
    const { kind, id, revision } = memoryScopeRefSchema
      .extend({ revision: z.coerce.number().int().positive() })
      .strict()
      .parse(query);
    const version = await ctx.memory.historyVersion({ kind, id }, revision);
    if (!version)
      throw new RouteError(
        404,
        'memory_history_version_missing',
        '此版本已不可用，请重新读取版本历史。'
      );
    return { version };
  })
} satisfies Route;

export const forgetMemoryRoute = {
  method: 'POST',
  path: '/api/v1/memory/records/forget',
  operation: 'memory.document.forget' as const,
  handler: guarded((ctx, { body }) => {
    const input = deleteScopedMemorySchema.parse(body);
    if (input.scope.kind === 'project') throw new CoreMemoryError('memory_invalid');
    return ctx.memory.forget(input);
  })
} satisfies Route;

export const memoryRecallPreviewRoute = {
  method: 'POST',
  path: '/api/v1/memory/recall-preview',
  operation: 'memory.recall.preview' as const,
  handler: guarded((ctx, { body }) => {
    const input = memoryRecallPreviewSchema.parse(body);
    const policy = ctx.selection();
    if (!policy) throw new RouteError(503, 'context_policy_unavailable', '记忆预览暂不可用。');
    return previewMemoryRecall(
      { document: (_actor: null, scope) => ctx.memory.document(scope) },
      null,
      input,
      policy,
      AbortSignal.timeout(5000)
    );
  })
} satisfies Route;

export const memoryRoutes = [
  memoryScopesRoute,
  memoryDocumentRoute,
  saveMemoryDocumentRoute,
  memoryHistoryRoute,
  memoryHistoryIndexRoute,
  memoryHistoryVersionRoute,
  forgetMemoryRoute,
  memoryRecallPreviewRoute
];

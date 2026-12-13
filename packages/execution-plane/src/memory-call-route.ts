import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import { MemoryCallError } from './memory-call-records.js';

export interface MemoryCallRouteContext {
  /** Reads one call record as the caller, under the host's Sessions application policy. */
  read(sessionId: string, itemId: string): Promise<unknown>;
}

export const memoryCallRoute: HostRoute<MemoryCallRouteContext> = {
  method: 'GET',
  path: '/api/v1/sessions/:sessionId/memory-calls/:itemId',
  operation: 'memory.call',
  async handler(ctx, { params }) {
    const { sessionId, itemId } = params as { sessionId: string; itemId: string };
    try {
      return await ctx.read(sessionId, itemId);
    } catch (error) {
      if (!(error instanceof MemoryCallError)) throw error;
      throw new RouteError(
        error.code === 'memory_call_denied'
          ? 403
          : error.code === 'memory_call_unavailable'
            ? 503
            : 409,
        error.code,
        '无法读取本次记忆记录，请刷新后重试。'
      );
    }
  }
};

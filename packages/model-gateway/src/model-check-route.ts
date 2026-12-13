import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import { modelCheckResult } from './model-readiness.js';

export interface ModelCheckRouteContext {
  /** The caller's identity; concurrent checks of one model by one caller share a call. */
  readonly caller: readonly unknown[];
  defaults(): Promise<{ defaultModelId?: string | null; effectiveModelId?: string | null }>;
  /**
   * The check of one model through this host's governed model path, or null
   * when the host cannot govern that call. A check never runs ungoverned.
   */
  checker(identifier: string): ((signal: AbortSignal) => Promise<void>) | null;
}

const checking = new Map<string, ReturnType<typeof modelCheckResult>>();

export const modelCheckRoute = {
  method: 'POST',
  path: '/api/v1/models/check',
  operation: 'model.check' as const,
  async handler(ctx, { body }) {
    const modelId = (body as { modelId?: unknown } | null)?.modelId;
    if (modelId !== undefined && (typeof modelId !== 'string' || !modelId.trim()))
      throw new RouteError(400, 'modelhub_invalid_request', 'Request body failed validation');
    const defaults = await ctx.defaults();
    const identifier = typeof modelId === 'string' ? modelId : defaults.effectiveModelId;
    if (!identifier) {
      const configured = defaults.defaultModelId && defaults.defaultModelId !== 'auto';
      return { ...defaults, status: configured ? 'unavailable' : 'empty' };
    }
    const check = ctx.checker(identifier);
    if (!check) throw new RouteError(503, 'model_check_unavailable', '模型检查暂不可用，请重试。');
    const key = JSON.stringify([...ctx.caller, identifier]);
    let pending = checking.get(key);
    if (!pending) {
      pending = modelCheckResult(() => check(AbortSignal.timeout(30_000))).finally(() =>
        checking.delete(key)
      );
      checking.set(key, pending);
    }
    return { ...defaults, checkedModelId: identifier, ...(await pending) };
  }
} satisfies HostRoute<ModelCheckRouteContext>;

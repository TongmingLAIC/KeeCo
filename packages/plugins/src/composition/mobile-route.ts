import {
  RouteError,
  RouteReply,
  hostRouteInput,
  type HostRoute
} from '@keeco/contracts/host-route';
import type { MobileEntry as TrustedEntryHandler } from './slots/mobile.host.js';

interface Refusal {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly message: string;
  /** The resource failure behind the code, when the route names one. */
  readonly reason?: string;
}

export interface TrustedRouteMount<Ctx> {
  /** The bridge payload schema; path parameters and the query or body arrive as one object. */
  readonly payload: {
    safeParse(raw: unknown): { success: true; data: Record<string, unknown> } | { success: false };
  };
  /** The HTTP query and body of a bridge payload that does not carry them as one object. */
  request?(payload: Record<string, unknown>): { query?: unknown; body?: unknown };
  /** The caller's context, built after the host admits the route's capability. */
  context(payload: Record<string, unknown>): Promise<Ctx>;
  readonly invalid: Refusal;
  /** The refusal for a failure the handler did not name. */
  failure(error: unknown): Refusal;
}

/** A route refusal as the bridge carries it. */
export const refused = (error: RouteError): Refusal => ({
  ok: false,
  status: error.status,
  code: error.code,
  message: error.message
});

/** The answer as an HTTP host serializes it: no undefined members, dates as text. */
const wire = (answer: unknown): unknown =>
  answer === undefined ? answer : JSON.parse(JSON.stringify(answer));

/** Runs a shared route definition as the trusted entry of its bridge operation. */
export function trustedRouteEntry<Ctx>(
  route: HostRoute<Ctx>,
  mount: TrustedRouteMount<Ctx>
): TrustedEntryHandler {
  const names = new Set(
    route.path
      .split('/')
      .filter((segment) => segment.startsWith(':'))
      .map((segment) => segment.slice(1))
  );
  return async (raw) => {
    const parsed = mount.payload.safeParse(raw);
    if (!parsed.success) return mount.invalid;
    const params: Record<string, unknown> = {};
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed.data))
      (names.has(key) ? params : rest)[key] = value;
    const shaped = mount.request?.(rest);
    const input = hostRouteInput(
      route,
      shaped
        ? { params, query: shaped.query ?? {}, body: shaped.body }
        : route.method === 'GET'
          ? { params, query: rest }
          : { params, query: {}, body: rest }
    );
    if (!input) return mount.invalid;
    try {
      const result = await route.handler(await mount.context(parsed.data), input);
      return result instanceof RouteReply
        ? { ok: true, status: result.status, body: wire(result.body) }
        : wire(result);
    } catch (error) {
      return error instanceof RouteError ? refused(error) : mount.failure(error);
    }
  };
}

export function mobileApplicationFailure(error: unknown) {
  const publicError = error instanceof Error && 'statusCode' in error;
  return {
    ok: false,
    status: publicError ? Number(error.statusCode) : 409,
    code: 'personal_application_failed',
    message: publicError ? error.message : '内容或权限已变化，请重新打开后重试。'
  } as const;
}

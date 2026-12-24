import { requestActor } from './host.js';
import type { Principal } from '@keeco/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/**
 * Plugin tool invocation surface, ported from the legacy Go
 * `bootstrap/apihttp/plugin_tools.go`. The handler owns session identity,
 * path/input validation and the legacy error envelope; real execution stays
 * behind the PluginToolInvoker port.
 *
 * The legacy dispatch chain (bootstrap apiprocess → harness wiring →
 * pluginruntime catalog/binding resolution → Cordis runtime InvokeTool) has no
 * counterpart in this profile yet — P10 delivered installation lifecycle and
 * trusted Cordis assembly, but per-tool dispatch is unmigrated except for
 * first-party tools. Unwired installations stay
 * 404; without Document+artifacts the port is null and the route answers the
 * legacy bounded 503 plugin_tool_unavailable. No tool result is ever fabricated.
 *
 * Error envelope (legacy flat shape, NOT the platform {error:{...}} shape):
 * 401 unauthorized · 404 plugin_tool_not_found · 400 invalid_request ·
 * 503 plugin_tool_unavailable · PluginToolFailure status/code passthrough.
 *
 * Documented deviations:
 * - Fastify URL-decodes path params once; the legacy handler unescaped the
 *   raw chi param a second time. Values containing literal percent escapes
 *   therefore validate differently at the edges.
 * - The router bounds path params at 256 chars (fail-closed 414) where the
 *   legacy handler answered 404 plugin_tool_not_found for values over its own
 *   256-char bound — same bound, earlier rejection.
 * - With identity active, unauthenticated calls are rejected by the platform
 *   session guard before this handler (platform 401 envelope); the legacy
 *   flat {code:'unauthorized'} only surfaces in the trusted-local profile.
 */

export interface PluginToolInvocation {
  readonly principal?: Principal;
  /** Only the host can bind an installation check to a personal template request. */
  readonly assertTemplateAccess?: () => Promise<void>;
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly installationId: string;
  readonly toolName: string;
  readonly idempotencyKey: string;
  /** The raw `input` JSON object from the request body. */
  readonly input: Record<string, unknown>;
}

/** Legacy apihttp.PluginToolFailure: status/code passthrough for invokers. */
export class PluginToolFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    cause?: Error,
    readonly publicMessage?: string
  ) {
    super(code === '' ? 'plugin tool invocation failed' : code, { cause });
    this.name = 'PluginToolFailure';
  }
}

export interface PluginToolInvoker {
  invokePluginTool(invocation: PluginToolInvocation): Promise<unknown>;
}

export interface PluginToolRouteOptions {
  invoker: PluginToolInvoker | ((request: FastifyRequest) => PluginToolInvoker) | null;
}

const MAX_PLUGIN_TOOL_REQUEST_BYTES = 1 << 20;

function writePluginToolFailure(
  reply: FastifyReply,
  status: number,
  code: string,
  message?: string
): FastifyReply {
  return reply.code(status).send({ code, ...(message ? { message } : {}) });
}

/** Keep internal failures diagnosable without writing request or document data to logs. */
function safeFailureDetails(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { errorType: typeof error };
  const candidate = error as Error & { code?: unknown; kernelCode?: unknown };
  const code =
    typeof candidate.code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(candidate.code)
      ? candidate.code
      : typeof candidate.kernelCode === 'string' &&
          /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(candidate.kernelCode)
        ? candidate.kernelCode
        : undefined;
  const stackFrames = candidate.stack
    ?.split('\n')
    .slice(1, 5)
    .map((frame) => frame.trim().slice(0, 240));
  return {
    errorName: /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(candidate.name) ? candidate.name : 'Error',
    ...(code ? { errorCode: code } : {}),
    ...(stackFrames?.length ? { stackFrames } : {})
  };
}

/** Legacy pluginToolPathValue (post-decode, see deviation note). */
function validPluginToolPathValue(value: string): boolean {
  return (
    value !== '' &&
    value.length <= 256 &&
    value.trim() === value &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\x00') &&
    !value.includes('\r') &&
    !value.includes('\n') &&
    !value.includes('\t') &&
    !value.includes(' ')
  );
}

export function registerPluginToolRoutes(
  app: FastifyInstance,
  options: PluginToolRouteOptions
): void {
  void app.register(async (scope) => {
    scope.addHook('onRequest', async (_request, reply) => {
      void reply.header('cache-control', 'no-store');
    });

    // Legacy decode: the body is JSON regardless of content type; parse
    // failures and oversize bodies answer invalid_request.
    const parseJsonBody = (
      _request: unknown,
      payload: NodeJS.ReadableStream,
      done: (error: Error | null, body?: unknown) => void
    ): void => {
      const chunks: Buffer[] = [];
      payload.on('data', (chunk: Buffer) => chunks.push(chunk));
      payload.on('error', (error: Error) => {
        done(error);
      });
      payload.on('end', () => {
        try {
          done(null, JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
        } catch {
          done(Object.assign(new Error('invalid JSON body'), { statusCode: 400 }));
        }
      });
    };
    scope.addContentTypeParser('*', parseJsonBody);
    scope.addContentTypeParser('text/plain', parseJsonBody);
    scope.setErrorHandler((error, _request, reply) => {
      const statusCode = (error as { statusCode?: number }).statusCode;
      if (statusCode === 400 || statusCode === 413 || statusCode === 415) {
        return writePluginToolFailure(reply, 400, 'invalid_request');
      }
      scope.log.error({ err: error }, 'plugin tool route failed');
      return writePluginToolFailure(reply, 503, 'plugin_tool_unavailable');
    });

    const invokeTool = async (request: FastifyRequest, reply: FastifyReply) => {
      const actor = requestActor(request);
      if (!actor) return writePluginToolFailure(reply, 401, 'unauthorized');
      const params = request.params as { installation: string; tool: string };
      if (
        !validPluginToolPathValue(params.installation) ||
        !validPluginToolPathValue(params.tool)
      ) {
        return writePluginToolFailure(reply, 404, 'plugin_tool_not_found');
      }
      const invoker =
        typeof options.invoker === 'function' ? options.invoker(request) : options.invoker;
      if (invoker === null) {
        request.log.error(
          { tool: params.tool, failurePhase: 'invoker_unavailable' },
          'plugin tool invocation unavailable'
        );
        return writePluginToolFailure(reply, 503, 'plugin_tool_unavailable');
      }
      const body = request.body;
      if (
        !isPlainInputEnvelope(body) ||
        body['input'] === undefined ||
        body['input'] === null ||
        typeof body['input'] !== 'object' ||
        Array.isArray(body['input'])
      ) {
        return writePluginToolFailure(reply, 400, 'invalid_request');
      }
      const idempotencyHeader = request.headers['idempotency-key'];
      let failurePhase = 'invoke';
      try {
        const payload = await invoker.invokePluginTool({
          ...((request as { keecoPrincipal?: Principal | null }).keecoPrincipal
            ? { principal: (request as { keecoPrincipal?: Principal | null }).keecoPrincipal! }
            : {}),
          tenantId: actor.tenantId,
          actorUserId: actor.userId,
          installationId: params.installation,
          toolName: params.tool,
          idempotencyKey: typeof idempotencyHeader === 'string' ? idempotencyHeader : '',
          input: body['input'] as Record<string, unknown>
        });
        if (payload === undefined) {
          request.log.error(
            { tool: params.tool, failurePhase: 'empty_result' },
            'plugin tool invocation unavailable'
          );
          return writePluginToolFailure(reply, 503, 'plugin_tool_unavailable');
        }
        failurePhase = 'send_response';
        await reply.send(payload);
      } catch (error) {
        const failure = error instanceof PluginToolFailure ? error : undefined;
        if (failure && failure.status >= 400 && failure.status <= 599 && failure.code !== '') {
          if (failure.status >= 500) {
            request.log.error(
              {
                tool: params.tool,
                failurePhase,
                failureCode: failure.code,
                failureStatus: failure.status,
                cause: safeFailureDetails(failure.cause)
              },
              'plugin tool invocation unavailable'
            );
          }
          return writePluginToolFailure(reply, failure.status, failure.code, failure.publicMessage);
        }
        request.log.error(
          {
            tool: params.tool,
            failurePhase,
            cause: safeFailureDetails(error)
          },
          'plugin tool invocation unavailable'
        );
        return writePluginToolFailure(reply, 503, 'plugin_tool_unavailable');
      }
    };
    scope.post(
      '/api/v1/plugins/:installation/tools/:tool',
      { bodyLimit: MAX_PLUGIN_TOOL_REQUEST_BYTES },
      invokeTool
    );
    scope.post(
      '/api/self/v1/plugins/:installation/tools/:tool',
      { bodyLimit: MAX_PLUGIN_TOOL_REQUEST_BYTES },
      invokeTool
    );
  });
}

/** Legacy strict decode: the only allowed field is `input`. */
function isPlainInputEnvelope(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => key === 'input')
  );
}

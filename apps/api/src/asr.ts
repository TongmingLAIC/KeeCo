import type { EnterpriseSpeechBinding } from './enterprise-speech-binding.js';
import type { SpeechModelResources } from './speech-models.js';
import type { ModelPrincipal } from '@keeco/model-gateway';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import {
  AsrError,
  AsrTransportError,
  asrPreferenceRoutes,
  asrRefusal,
  updateAsrPreferenceRoute,
  type AsrEvent,
  type AsrPreferenceRouteContext,
  type AsrService,
  type AsrSettingsView
} from '@keeco/asr';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes } from './host-routes.js';

/**
 * ASR HTTP + WebSocket surfaces, ported from the legacy Go
 * `asr/transport/http`: tenant settings management, self-service preference,
 * and the browser-to-upstream streaming WebSocket relay. Error codes,
 * messages, frame shapes, and limits are byte-identical to the legacy
 * contract; wire casing of masked credential fields follows the frontend
 * contract (src/client/shared/api/asrStream.ts AsrSecretMask).
 */

export const ASR_STREAM_PROTOCOL = 'tlaic.asr-stream.v1';
export const ASR_STREAM_PATH = '/api/self/v1/asr-stream';

const MAX_ASR_BODY_BYTES = 16 << 10;
const ASR_STREAM_READ_LIMIT = 64 << 10; // 100ms of PCM16LE/16k mono is ~3.2KB.
const ASR_IDLE_TIMEOUT_MS = 5 * 60_000;
// Meeting mode shares this stream with short voice input; the idle timer
// still bounds abandoned sockets while active meetings may span a workday.
const ASR_MAX_CONNECTION_AGE_MS = 8 * 60 * 60_000;
const ASR_WRITE_WAIT_MS = 15_000;

/** Legacy asrUpstreamErrorMessage: provider failures are never exposed raw. */
const ASR_UPSTREAM_ERROR_MESSAGE = '语音识别上游错误。';
const ASR_NOT_CONFIGURED_MESSAGE = '流式语音识别未配置';
const ASR_UPSTREAM_WRITE_FAILED_MESSAGE = '语音识别上游写入失败。';

export interface AsrActor {
  modelPrincipal?: ModelPrincipal;
  accountAuthentication?: ModelPrincipal['accountAuthentication'];
  tenantId: string;
  userId: string;
  admin: boolean;
}

export interface AsrRouteOptions {
  service: AsrService | (() => AsrService);
  personalOnly?: boolean;
  enterpriseBinding?: EnterpriseSpeechBinding;
  models?: SpeechModelResources | undefined;
  resolveActor: (request: FastifyRequest) => AsrActor | Promise<AsrActor>;
}

const ERROR_STATUS: Record<string, number> = {
  asr_invalid: 400,
  asr_request_invalid: 400,
  asr_settings_read: 500,
  asr_settings_write: 500,
  asr_preference_read: 500,
  asr_preference_write: 500,
  asr_not_configured: 503,
  asr_upstream_unavailable: 503,
  asr_unavailable: 503
};

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  if (error instanceof AsrError) {
    fail(reply, request, ERROR_STATUS[error.code] ?? 500, error.code, error.message);
    return;
  }
  fail(reply, request, 503, 'asr_unavailable', '语音识别服务不可用。');
}

function settingsWire(view: AsrSettingsView) {
  return {
    enabled: view.enabled,
    provider: view.provider,
    providerConfig: view.providerConfig,
    configured: view.configured
  };
}

export function registerAsrRoutes(app: FastifyInstance, options: AsrRouteOptions): void {
  const { resolveActor } = options;
  const service = () =>
    typeof options.service === 'function' ? options.service() : options.service;

  // Scoped so the legacy "invalid body" problem shape applies only here.
  void app.register((scope, _opts, done) => {
    scope.setErrorHandler((error, request, reply) => {
      if (
        typeof error === 'object' &&
        error !== null &&
        (error as { code?: string }).code?.startsWith('FST_ERR_CTP') &&
        (error as { statusCode?: number }).statusCode === 400
      ) {
        // Legacy decodeASRBody: any undecodable body answers asr_request_invalid.
        fail(reply, request, 400, 'asr_request_invalid', '请求体不是有效的 JSON 对象。');
        return;
      }
      sendError(error, request, reply);
    });

    scope.get('/api/self/v1/asr-models', async (request) => {
      const actor = await resolveActor(request);
      return {
        models: options.models ? await options.models.list(actor.modelPrincipal ?? actor) : []
      };
    });

    const enterpriseBinding = options.enterpriseBinding;
    if (enterpriseBinding) {
      const path = '/api/v1/settings/enterprise-speech-model';
      for (const method of ['GET', 'POST'] as const) {
        scope.route({
          method,
          url: path,
          handler: async (request, reply) => {
            const actor = await resolveActor(request);
            if (!actor.admin) return fail(reply, request, 403, 'forbidden', 'Forbidden.');
            try {
              return method === 'GET'
                ? await enterpriseBinding.settings(actor.tenantId)
                : await enterpriseBinding.update(
                    actor.tenantId,
                    (request.body as { modelId?: unknown } | null)?.modelId
                  );
            } catch (error) {
              return sendError(error, request, reply);
            }
          }
        });
      }
    }
    if (!options.personalOnly) {
      scope.get('/api/center/v1/settings/asr', async (request, reply) => {
        const actor = await resolveActor(request);
        if (!actor.admin) {
          return fail(reply, request, 403, 'forbidden', 'Forbidden.');
        }
        try {
          return reply.send(settingsWire(await service().getSettingsView(actor.tenantId)));
        } catch (error) {
          return sendError(error, request, reply);
        }
      });

      scope.post(
        '/api/center/v1/settings/asr/update',
        { bodyLimit: MAX_ASR_BODY_BYTES + 1 },
        async (request, reply) => {
          const actor = await resolveActor(request);
          if (!actor.admin) {
            return fail(reply, request, 403, 'forbidden', 'Forbidden.');
          }
          const body = (request.body ?? {}) as {
            enabled?: boolean;
            provider?: string;
            providerConfig?: Record<string, string>;
          };
          try {
            const view = await service().updateSettings(actor.tenantId, {
              enabled: body.enabled === true,
              provider: typeof body.provider === 'string' ? body.provider : '',
              providerConfig: body.providerConfig ?? {}
            });
            return reply.send(settingsWire(view));
          } catch (error) {
            return sendError(error, request, reply);
          }
        }
      );
    }
    scope.addHook('onRoute', (route) => {
      if (route.url === updateAsrPreferenceRoute.path) route.bodyLimit = MAX_ASR_BODY_BYTES + 1;
    });
    mountHostRoutes(scope, asrPreferenceRoutes, {
      async context(request): Promise<AsrPreferenceRouteContext> {
        const { tenantId, userId } = await resolveActor(request);
        return { tenantId, userId, service: service() };
      },
      invalid: () => new RouteError(400, 'asr_request_invalid', '语音配置格式无效。'),
      failure: asrRefusal
    });
    done();
  });
}

export interface AsrStreamRouteOptions {
  validateLegacyStream?: (actor: AsrActor) => Promise<void>;
  models?: SpeechModelResources | undefined;
  path?: string;
  requireModel?: boolean;
  allowEnterpriseBinding?: boolean;
  revalidate?: (request: FastifyRequest) => Promise<void>;
  service: AsrService | (() => AsrService);
  /**
   * Resolves the verified upgrade principal; trusted-local assemblies (no
   * identity) fall back to the legacy placeholder scope.
   */
  resolveActor: (request: FastifyRequest) => AsrActor | Promise<AsrActor>;
}

interface DownstreamFrame {
  type: string;
  text?: string;
  message?: string;
  retryable?: boolean;
}

/**
 * Legacy StreamChannel: upgrades one authenticated connection and bridges
 * browser PCM audio to the tenant-configured streaming ASR provider.
 * Downstream frames: {"type":"ready"}, {"type":"partial","text":...},
 * {"type":"final","text":...}, {"type":"error","message":...},
 * {"type":"ended"}. Upstream frames: binary PCM16LE/16k/mono audio and text
 * {"type":"stop"} to finish audio.
 */
export function registerAsrStreamRoute(app: FastifyInstance, options: AsrStreamRouteOptions): void {
  const { resolveActor } = options;
  const service = () =>
    typeof options.service === 'function' ? options.service() : options.service;

  app.get(
    options.path ?? ASR_STREAM_PATH,
    { websocket: true },
    async (socket: WebSocket, request) => {
      const offered = (request.headers['sec-websocket-protocol'] ?? '')
        .split(',')
        .map((entry) => entry.trim());
      if (!offered.includes(ASR_STREAM_PROTOCOL)) {
        socket.close(1002, 'asr stream subprotocol required');
        return;
      }
      let actor: AsrActor;
      try {
        actor = await resolveActor(request);
      } catch {
        socket.close(1008, 'speech authorization required');
        return;
      }

      let settled = false;
      let downstreamClosed = false;
      socket.once('close', () => {
        downstreamClosed = true;
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(ageTimer);
      });
      let idleTimer: NodeJS.Timeout | null = null;
      const ageTimer = setTimeout(
        () => finish(1000, 'asr stream closed'),
        ASR_MAX_CONNECTION_AGE_MS
      );
      ageTimer.unref?.();

      const resetIdle = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => finish(1000, 'asr stream idle'), ASR_IDLE_TIMEOUT_MS);
        idleTimer.unref?.();
      };

      const writeFrame = (frame: DownstreamFrame): Promise<void> =>
        new Promise((resolve, reject) => {
          if (socket.readyState !== socket.OPEN) {
            reject(new Error('asr relay: downstream closed'));
            return;
          }
          const timer = setTimeout(
            () => reject(new Error('asr relay: write timed out')),
            ASR_WRITE_WAIT_MS
          );
          socket.send(JSON.stringify(frame), (error) => {
            clearTimeout(timer);
            if (error) reject(error);
            else resolve();
          });
        });

      function finish(code: number, reason: string): void {
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(ageTimer);
        if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) {
          socket.close(code, reason);
        }
      }

      void (async () => {
        let client;
        try {
          const query = request.query as Record<string, unknown>;
          const modelId = query['modelId'];
          const bound = query['enterpriseBinding'];
          if (bound !== undefined && (bound !== '1' || !options.allowEnterpriseBinding))
            throw new AsrError('asr_invalid', '企业转写模型不可用。');
          if (modelId !== undefined || options.requireModel || bound !== undefined) {
            if (typeof modelId !== 'string' || !modelId || modelId.length > 2048 || !options.models)
              throw new AsrError('asr_invalid', '请选择可用的实时转写模型。');
            client = await options.models.open(
              actor.modelPrincipal ?? actor,
              modelId,
              bound === '1'
            );
          } else {
            const { guardSpeechStream } = await import('./speech-models.js');
            client = await guardSpeechStream(
              async () => (await service().openStream(actor.tenantId, actor.userId)).client,
              () => options.validateLegacyStream?.(actor) ?? Promise.resolve()
            );
          }
          if (options.revalidate) {
            const { guardSpeechStream } = await import('./speech-models.js');
            const selected = client;
            try {
              client = await guardSpeechStream(
                async () => selected,
                () => options.revalidate!(request)
              );
            } catch (error) {
              await selected.close();
              throw error;
            }
          }
        } catch (error) {
          const message =
            error instanceof AsrError && error.code === 'asr_not_configured'
              ? ASR_NOT_CONFIGURED_MESSAGE
              : error instanceof AsrError
                ? error.message
                : options.models && (request.query as Record<string, unknown>)['modelId']
                  ? '转写模型不可用或授权已失效，请重新选择。'
                  : ASR_UPSTREAM_ERROR_MESSAGE;
          await writeFrame({ type: 'error', message }).catch(() => undefined);
          finish(1000, 'asr unavailable');
          return;
        }
        settled = true;
        if (downstreamClosed || socket.readyState !== socket.OPEN) {
          await client.close();
          return;
        }
        resetIdle();

        socket.on('close', () => {
          void client.close();
          if (idleTimer) clearTimeout(idleTimer);
          clearTimeout(ageTimer);
        });

        let stopping = false;
        // Upstream pump: normalized provider events become downstream frames;
        // provider error details never cross the relay.
        const pump = (async () => {
          for await (const event of client.events()) {
            const frame = frameFor(event);
            if (!frame) continue;
            try {
              await writeFrame(frame);
            } catch {
              return;
            }
            if (event.kind === 'ended' || event.kind === 'error') return;
          }
          await writeFrame(
            stopping
              ? { type: 'ended' }
              : { type: 'error', message: ASR_UPSTREAM_ERROR_MESSAGE, retryable: true }
          );
        })();
        void pump.then(
          () => finish(1000, 'asr stream closed'),
          () => finish(1011, 'asr stream failure')
        );

        try {
          await writeFrame({ type: 'ready' });
        } catch {
          void client.close();
          return;
        }

        let writes = Promise.resolve();
        let queuedBytes = 0;
        const enqueue = (work: () => Promise<void>, bytes = 0) => {
          queuedBytes += bytes;
          if (queuedBytes > 1 << 20) {
            finish(1009, 'audio backlog too large');
            return;
          }
          writes = writes
            .then(work)
            .catch(async (cause: unknown) => {
              await writeFrame({
                type: 'error',
                message: ASR_UPSTREAM_WRITE_FAILED_MESSAGE,
                ...(cause instanceof AsrTransportError ? { retryable: true } : {})
              }).catch(() => undefined);
              await client.close();
              finish(1000, 'asr stream closed');
            })
            .finally(() => {
              queuedBytes -= bytes;
            });
        };
        socket.on('message', (data: Buffer, isBinary: boolean) => {
          // Legacy SetReadLimit(64<<10): oversized frames kill the connection.
          if (data.byteLength > ASR_STREAM_READ_LIMIT) {
            socket.close(1009, 'message too big');
            return;
          }
          resetIdle();
          if (stopping) return;
          if (isBinary) {
            enqueue(() => client.sendAudio(data), data.byteLength);
            return;
          }
          try {
            const control = JSON.parse(data.toString('utf8')) as { type?: string };
            if ((control.type ?? '').trim() === 'stop') {
              stopping = true;
              enqueue(() => client.finish());
            }
          } catch {
            // Legacy: undecodable text frames are ignored.
          }
        });
      })().catch(() => {
        if (!settled) finish(1011, 'asr stream failure');
      });
    }
  );
}

function frameFor(event: AsrEvent): DownstreamFrame | null {
  switch (event.kind) {
    case 'partial':
    case 'final':
      return { type: event.kind, text: event.text ?? '' };
    case 'error':
      return {
        type: 'error',
        message: event.cause instanceof AsrError ? event.cause.message : ASR_UPSTREAM_ERROR_MESSAGE,
        ...(event.cause instanceof AsrTransportError ? { retryable: true } : {})
      };
    case 'ended':
      return { type: 'ended' };
    case 'usage':
      return null; // Accounting belongs to the trusted gateway, never the UI relay.
  }
}

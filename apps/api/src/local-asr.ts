import type { SpeechModelResources } from './speech-models.js';
import { AsrError, type AsrService } from '@keeco/asr';
import type { LocalOwnerSession } from '@keeco/identity';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ASR_STREAM_PATH, ASR_STREAM_PROTOCOL, registerAsrStreamRoute } from './asr.js';
import { registerLocalWebsocket } from './local-websocket.js';
import { readSessionToken } from './session-auth.js';
import type { ProductDomains } from './shared-domains.js';

export async function mountLocalAsr(
  app: FastifyInstance,
  options: {
    product: Pick<ProductDomains, 'asr'>;
    service: () => AsrService | undefined;
    cookieName: string;
    models?: SpeechModelResources;
    validateLegacyStream?: import('./asr.js').AsrStreamRouteOptions['validateLegacyStream'];
    resolve: (token: string) => Promise<LocalOwnerSession | null>;
  }
): Promise<void> {
  const service = () => {
    const current = options.service();
    if (!current) throw new AsrError('asr_unavailable', '语音服务暂不可用。');
    return current;
  };
  const resolveActor = (request: FastifyRequest) => {
    const actor = request.localActor;
    if (!actor?.ownerId)
      throw Object.assign(new Error('Local owner required'), { statusCode: 401 });
    return { tenantId: actor.tenantId, userId: actor.userId, admin: false, modelPrincipal: actor };
  };
  registerLocalWebsocket(app, ASR_STREAM_PATH, ASR_STREAM_PROTOCOL);
  const within = (mount: (routes: FastifyInstance) => void) =>
    app.register(async (routes) => {
      routes.addHook('onRequest', async (request, reply) => {
        if (!request.url.startsWith('/api/self/v1/asr-')) return;
        const upgrading = request.headers.upgrade?.toLowerCase() === 'websocket';
        if ((upgrading || request.method === 'POST') && !request.headers.origin) {
          return reply
            .code(403)
            .send({ error: { code: 'local_origin_required', message: '需要本机应用来源。' } });
        }
        if (!upgrading) return;
        const token = readSessionToken(request.headers.cookie, options.cookieName);
        const ownerId = request.localActor?.ownerId;
        const timer = setInterval(() => {
          void options
            .resolve(token ?? '')
            .then((principal) => {
              if (principal?.owner.ownerId !== ownerId) request.raw.socket.destroy();
            })
            .catch(() => request.raw.socket.destroy());
        }, 1000);
        timer.unref();
        request.raw.socket.once('close', () => clearInterval(timer));
      });
      mount(routes);
    });
  options.product.asr(
    { service, resolveActor, models: options.models, personalOnly: true },
    within
  );
  void within((routes) =>
    registerAsrStreamRoute(routes, {
      service,
      resolveActor,
      models: options.models,
      ...(options.validateLegacyStream
        ? { validateLegacyStream: options.validateLegacyStream }
        : {})
    })
  );
}

import { Readable } from 'node:stream';
import { TLSSocket } from 'node:tls';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { securityPolicyRefusal, VideoJobError } from '@keeco/model-gateway';
import type { NativeGatewayActor, NativeGatewayOptions } from './gateway-native.js';

/** Both session and API-key surfaces reuse their existing authentication and scope fence. */
export function registerNativeVideoRoutes(
  app: FastifyInstance,
  prefix: string,
  requireActor: (
    request: FastifyRequest,
    reply: FastifyReply
  ) => Promise<NativeGatewayActor | null>,
  options: NativeGatewayOptions
) {
  const handler =
    (action: 'create' | 'list' | 'get' | 'cancel' | 'content' | 'last-frame') =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const actor = await requireActor(request, reply);
      if (!actor) return reply;
      if (!options.videoGateway)
        return reply.code(503).send({
          error: {
            code: 'video_gateway_unavailable',
            message: 'Video gateway or artifact storage is unavailable.'
          }
        });
      try {
        const policy = await options.securityPolicies?.get(actor.tenantId);
        if (policy) {
          const refusal = securityPolicyRefusal(policy, {
            body: request.body ?? {},
            mtls: request.raw.socket instanceof TLSSocket && request.raw.socket.authorized
          });
          if (refusal)
            return reply.code(refusal === 'body_too_large' ? 413 : 403).send({
              error: { code: refusal, message: 'Gateway security policy denied the request.' }
            });
        }
        const gateway = options.videoGateway;
        const view = (item: Awaited<ReturnType<typeof gateway.get>>) =>
          actor.publicModelId ? { ...item, model: actor.publicModelId(item.model) } : item;
        if (action === 'create') {
          if (
            !request.body ||
            typeof request.body !== 'object' ||
            Array.isArray(request.body) ||
            Buffer.isBuffer(request.body)
          )
            throw new VideoJobError('invalid_video_request', 400);
          const body = request.body as Record<string, unknown>;
          if (typeof body['model'] !== 'string')
            throw new VideoJobError('invalid_video_request', 400);
          const model = actor.resolveModel?.(body['model']) ?? body['model'];
          await actor.authorizeModel?.(model, 'video.generations');
          const key = request.headers['idempotency-key'];
          const result = await gateway.create(
            actor,
            { ...body, model },
            typeof key === 'string' ? key : ''
          );
          return reply.code(202).send(view(result));
        }
        if (action === 'list') {
          const model = (request.query as { model?: string }).model;
          const items = await gateway.list(
            actor,
            typeof model === 'string' ? (actor.resolveModel?.(model) ?? model) : undefined
          );
          const visible = [];
          for (const item of items) {
            try {
              await actor.authorizeModel?.(item.model, 'video.generations');
              visible.push(view(item));
            } catch {
              /* Scope-filter the authenticated owner's listing. */
            }
          }
          return reply.send({ data: visible });
        }
        const id = (request.params as { id: string }).id;
        const item = await gateway.get(actor, id);
        await actor.authorizeModel?.(item.model, 'video.generations');
        if (action === 'content' || action === 'last-frame')
          return sendVideoContent(
            request,
            reply,
            gateway,
            actor,
            id,
            action === 'last-frame' ? action : 'video'
          );
        return reply.send(view(action === 'cancel' ? await gateway.cancel(actor, id) : item));
      } catch (error) {
        const known = error as { httpStatus?: number; status?: number; code?: string };
        const status = known.httpStatus ?? known.status ?? 503;
        return reply.code(status >= 400 && status <= 599 ? status : 503).send({
          error: {
            code: known.code ?? 'video_gateway_unavailable',
            message: 'Video request could not be completed.'
          }
        });
      }
    };
  app.post(`${prefix}/videos`, { bodyLimit: 12 * 1024 * 1024 }, handler('create'));
  app.get(`${prefix}/videos`, handler('list'));
  app.get(`${prefix}/videos/:id`, handler('get'));
  app.post(`${prefix}/videos/:id/cancel`, handler('cancel'));
  // Video byte stream: keep the stream untouched by the response compression
  // registered in app-core.
  app.get(`${prefix}/videos/:id/content`, { compress: false }, handler('content'));
  app.get(`${prefix}/videos/:id/last-frame`, handler('last-frame'));
}

export async function sendVideoContent(
  request: FastifyRequest,
  reply: FastifyReply,
  gateway: NonNullable<NativeGatewayOptions['videoGateway']>,
  actor: NativeGatewayActor,
  id: string,
  kind: 'video' | 'last-frame' = 'video'
) {
  const abort = new AbortController();
  const closed = () => abort.abort();
  reply.raw.once('close', closed);
  try {
    const { record, reader } = await gateway.content(actor, id, abort.signal, kind);
    const content = async function* () {
      try {
        for (;;) {
          const chunk = await reader.next();
          if (chunk.done) break;
          yield chunk.value;
        }
      } finally {
        await reader.close();
        reply.raw.removeListener('close', closed);
      }
    };
    const imageExtension =
      record.mediaType === 'image/jpeg' ? 'jpg' : record.mediaType.split('/')[1];
    const filename =
      kind === 'video' ? `video-${id}.mp4` : `video-${id}-last-frame.${imageExtension}`;
    return reply
      .header('content-type', record.mediaType)
      .header('content-length', record.sizeBytes)
      .header('cache-control', 'private, no-store')
      .header('content-disposition', `attachment; filename="${filename}"`)
      .send(Readable.from(content()));
  } catch (error) {
    reply.raw.removeListener('close', closed);
    throw error;
  }
}

import { TLSSocket } from 'node:tls';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type WebSocket from 'ws';
import { modelRealtimeGateway } from '@keeco/contracts/model-protocol';
import { newEntityId } from '@keeco/ids';
import {
  resolveAuthorizedModel,
  openRealtimeModel,
  REALTIME_FRAME_BYTES,
  type ModelPrincipal,
  type ModelRealtimeDial
} from '@keeco/model-gateway';
import { createNativeModelLifecycle, type GovernedNativeOptions } from '@keeco/execution-plane';
import { dialModelRealtime } from './model-realtime-socket.js';

export const MODEL_REALTIME_PROTOCOL = modelRealtimeGateway.subprotocol;
export const MODEL_REALTIME_PATH = modelRealtimeGateway.sessionPath;
export const MODEL_REALTIME_KEY_PATH = modelRealtimeGateway.keyPath;
const protocol = 'model.realtime';
type Actor = ModelPrincipal & {
  resolveModel?(model: string): string;
  authorizeModel?(id: string, protocol: string): Promise<void>;
};

function emit(socket: WebSocket, data: Buffer | string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('model_realtime_timeout')), 10_000);
    socket.send(data, (error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}

export function registerRealtimeGateway(
  app: FastifyInstance,
  path: typeof MODEL_REALTIME_PATH | typeof MODEL_REALTIME_KEY_PATH,
  options: GovernedNativeOptions & {
    resolveActor(request: FastifyRequest, reply: FastifyReply): Promise<Actor | null>;
    dial?: ModelRealtimeDial;
  }
) {
  const sessions = new WeakMap<FastifyRequest, { actor: Actor; model: string }>();
  app.get(
    path,
    {
      websocket: true,
      preValidation: async (request, reply) => {
        const query = request.query as Record<string, unknown>;
        const model = query['model'];
        if (
          typeof model !== 'string' ||
          !model.trim() ||
          model.length > (path === MODEL_REALTIME_KEY_PATH ? 128 + 1 + 256 : 256) ||
          request.headers['sec-websocket-protocol']?.trim() !== MODEL_REALTIME_PROTOCOL
        )
          return reply.code(400).send({ error: { code: 'model_realtime_invalid' } });
        const actor = await options.resolveActor(request, reply);
        if (!actor) {
          if (!reply.sent)
            return reply.code(401).send({ error: { code: 'authentication_required' } });
          return reply;
        }
        try {
          const resolved = actor.resolveModel?.(model.trim()) ?? model.trim();
          await actor.authorizeModel?.(resolved, protocol);
          sessions.set(request, { actor, model: resolved });
        } catch {
          return reply.code(403).send({ error: { code: 'model_not_authorized' } });
        }
      }
    },
    (socket: WebSocket, request) => {
      const selected = sessions.get(request);
      if (!selected || socket.protocol !== MODEL_REALTIME_PROTOCOL) return socket.terminate();
      const { actor, model } = selected;
      const controller = new AbortController();
      const signal = controller.signal;
      let stream: Awaited<ReturnType<typeof openRealtimeModel>> | undefined;
      const terminate = () => {
        controller.abort();
        socket.terminate();
      };
      const close = (code: number) => {
        if (socket.readyState !== socket.OPEN) return;
        socket.close(code);
        const timer = setTimeout(terminate, 2000);
        timer.unref();
        socket.once('close', () => clearTimeout(timer));
      };
      let rejected = false;
      const reject = (code: number) => {
        rejected = true;
        close(code);
        controller.abort();
      };
      const fail = () => reject(1011);
      socket.once('close', () => controller.abort());
      socket.on('error', terminate);
      socket.on('message', (raw: Buffer, binary: boolean) => {
        if (!stream || raw.byteLength > REALTIME_FRAME_BYTES) {
          reject(stream ? 1009 : 1008);
          return;
        }
        if (!binary) {
          try {
            const input = JSON.parse(raw.toString('utf8'));
            if (input?.type === 'finish' && Object.keys(input).length === 1) {
              void stream.finish().catch(fail);
              return;
            }
          } catch {
            fail();
            return;
          }
        }
        void stream.send(raw, binary).catch(fail);
      });
      void (async () => {
        const binding = await resolveAuthorizedModel(
          options.store,
          options.policy,
          actor,
          model,
          protocol
        );
        const authorize = async (frameBytes = 0) => {
          if (socket.readyState !== socket.OPEN) controller.abort();
          signal.throwIfAborted();
          await actor.authorizeModel?.(model, protocol);
          const rules = await options.store.getSecurityPolicy(binding.model.tenantId);
          if (
            (rules.maxBodyBytes && frameBytes > rules.maxBodyBytes) ||
            rules.dlpEnabled ||
            rules.wafEnabled ||
            rules.systemPrompt ||
            !rules.allowTools ||
            (rules.clientMtlsRequired &&
              !(request.raw.socket instanceof TLSSocket && request.raw.socket.authorized))
          )
            throw new Error('model_realtime_policy_unsupported');
        };
        await authorize();
        const lifecycle = await createNativeModelLifecycle(options)(
          binding,
          actor,
          { protocol, operation: 'stream', body: {}, signal },
          {
            logicalRequestId: newEntityId(),
            attemptId: newEntityId(),
            attempt: 1,
            ingressProtocol: protocol,
            routingStrategy: 'priority'
          }
        );
        let dispatched = false,
          receivedBytes = 0;
        let finish: Promise<void> | undefined;
        try {
          await lifecycle.beforeDispatch?.();
          stream = await openRealtimeModel({
            store: options.store,
            policy: options.policy,
            credentials: options.credentials,
            ...(options.graphs && { graphs: options.graphs }),
            binding,
            actor,
            authorize,
            signal,
            dial: (url, headers) => {
              const channel = (options.dial ?? dialModelRealtime)(url, headers);
              dispatched = true;
              return channel;
            },
            beforeDial: async () => {
              await lifecycle.beforeSend?.();
            },
            receive: async (data) => {
              receivedBytes += Buffer.byteLength(data);
              await emit(socket, data);
            },
            settled: async (status) => {
              if (rejected) status = 'failed';
              close(status === 'failed' ? 1011 : 1000);
              await settle(status);
            }
          });
          await emit(socket, '{"type":"ready"}');
        } catch (error) {
          await settle(signal.aborted && !rejected ? 'cancelled' : 'failed');
          throw error;
        }
        function settle(status: 'cancelled' | 'succeeded' | 'failed') {
          return (finish ??= lifecycle.settle({
            status,
            dispatched,
            receivedBytes,
            statusCode: status === 'succeeded' ? 200 : status === 'cancelled' ? 499 : 502,
            ...(status === 'failed' && { errorCode: 'model_realtime_failed' }),
            ...(dispatched && { measurements: [{ unit: 'request', quantity: '1' }] })
          }));
        }
      })().catch(fail);
    }
  );
}

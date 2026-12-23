import type {
  FastifyInstance,
  FastifyRequest,
  FastifyReply,
  preValidationAsyncHookHandler,
  preHandlerAsyncHookHandler
} from 'fastify';
import type { CatalogActor, ModelCatalogService } from '@keeco/model-gateway';
import type { ZodType } from 'zod';

export interface ModelConnectorOptions {
  localConnections?: boolean;
}
export interface CatalogHttp {
  handleCatalogRequest<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    action: () => Promise<T>
  ): Promise<FastifyReply | T>;
  parseBody<T>(schema: ZodType<T>, request: FastifyRequest, reply: FastifyReply): T | null;
  requireQueryId(request: FastifyRequest, reply: FastifyReply, name: 'id'): string | null;
}
export type ModelConnector = (
  app: FastifyInstance,
  host: {
    service: Pick<ModelCatalogService, 'createProvider'>;
    actor(request: FastifyRequest): Promise<CatalogActor>;
    addOwnScope: preValidationAsyncHookHandler;
    captureSourceAuthor: preHandlerAsyncHookHandler;
    http: CatalogHttp;
  },
  options: ModelConnectorOptions
) => void;

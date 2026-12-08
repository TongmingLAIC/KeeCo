import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType } from 'zod';
import { CatalogError } from '@keeco/model-gateway';

export function sendCatalogError(error: unknown, request: FastifyRequest, reply: FastifyReply) {
  if (!(error instanceof CatalogError)) return false;
  reply.code(error.httpStatus).send({
    error: { code: error.code, message: error.message, requestId: request.id }
  });
  return true;
}

export async function handleCatalogRequest<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  action: () => Promise<T>
): Promise<FastifyReply | T> {
  try {
    return await action();
  } catch (error) {
    if (sendCatalogError(error, request, reply)) return reply;
    throw error;
  }
}

export function invalidBody(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return reply.code(400).send({
    error: {
      code: 'modelhub_invalid_request',
      message: 'Request body failed validation',
      requestId: request.id
    }
  });
}

export function invalidQuery(
  request: FastifyRequest,
  reply: FastifyReply,
  name: string
): FastifyReply {
  return reply.code(400).send({
    error: {
      code: 'modelhub_invalid_request',
      message: `Missing required query parameter: ${name}`,
      requestId: request.id
    }
  });
}

export function requireQueryId(
  request: FastifyRequest,
  reply: FastifyReply,
  name: 'id' | 'routeId' | 'query'
): string | null {
  const value = (request.query as Record<string, unknown>)[name];
  if (typeof value !== 'string' || !value) {
    invalidQuery(request, reply, name);
    return null;
  }
  return value;
}

export function parseBody<T>(
  schema: ZodType<T>,
  request: FastifyRequest,
  reply: FastifyReply
): T | null {
  const result = schema.safeParse(request.body);
  if (!result.success) {
    invalidBody(request, reply);
    return null;
  }
  return result.data;
}

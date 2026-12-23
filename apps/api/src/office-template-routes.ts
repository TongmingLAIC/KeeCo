import { requestActor } from './host.js';
import type { Principal, ApplicationInvocation } from '@keeco/contracts';
import { documentDigest } from '@keeco/document';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  OFFICE_DEPLOYMENT_INSTALLATION,
  type OfficeInvocationPort
} from '@keeco/plugins/composition/libraries/documents/authorization';
import { OfficeServiceError } from '@keeco/office';

/**
 * Template catalog HTTP. The Office plugin owns the catalog; these routes only
 * forward list and detail. A missing or stopped plugin answers that it is off
 * and never sends an empty catalog in its place.
 */

const DISABLED = 'Office 插件未启用';

const STATUS: Record<string, number> = {
  invalid_request: 400,
  not_found: 404,
  permission_denied: 403,
  unavailable: 503
};

function fail(reply: FastifyReply, status: number, code: string, message?: string): FastifyReply {
  return reply.code(status).send({ code, ...(message ? { message } : {}) });
}

const actorOf = (request: FastifyRequest) => requestActor(request) ?? undefined;

function applicationOf(request: FastifyRequest): { application?: ApplicationInvocation } {
  const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
  return principal && principal.kind !== 'agent-run'
    ? { application: { kind: 'human', principal } }
    : {};
}

function queryText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function registerOfficeTemplateRoutes(
  app: FastifyInstance,
  options: { office: () => OfficeInvocationPort | undefined }
): void {
  const list = async (
    request: FastifyRequest,
    reply: FastifyReply,
    operation: 'listtemplates' | 'listthemes'
  ) => {
    const actor = actorOf(request);
    if (!actor) return fail(reply, 401, 'unauthorized');
    let office: OfficeInvocationPort | undefined;
    try {
      office = options.office();
    } catch {
      office = undefined;
    }
    if (!office) return fail(reply, 503, 'unavailable', DISABLED);
    const query = request.query;
    if (query !== null && (typeof query !== 'object' || Array.isArray(query)))
      return fail(reply, 400, 'invalid_request');
    const record = query as Record<string, unknown>;
    if (Object.values(record).some((value) => value !== undefined && typeof value !== 'string'))
      return fail(reply, 400, 'invalid_request');
    const filter: Record<string, string> = {};
    const format = queryText(record['format']);
    const kind = queryText(record['kind']);
    const tag = queryText(record['tag']);
    const source = queryText(record['source']);
    if (format) filter['format'] = format;
    if (operation === 'listtemplates' && kind) filter['kind'] = kind;
    if (tag) filter['tag'] = tag;
    if (source) filter['source'] = source;
    try {
      const callId = `office-http-${documentDigest(Buffer.from(`${actor.userId}\u0000${operation}`)).slice(0, 24)}`;
      const payload = await office.invokeWithContext(
        {
          actor,
          installationId: OFFICE_DEPLOYMENT_INSTALLATION,
          callId,
          turnId: callId,
          source: 'human',
          ...applicationOf(request)
        },
        operation,
        JSON.stringify(filter),
        ''
      );
      if (
        payload === null ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        !Array.isArray((payload as { templates?: unknown }).templates)
      )
        return fail(reply, 503, 'unavailable', '模板目录暂时不可用。');
      return reply.send(payload);
    } catch (error) {
      if (error instanceof OfficeServiceError) {
        const status = STATUS[error.code] ?? 503;
        return fail(reply, status, error.code, error.message || DISABLED);
      }
      return fail(reply, 503, 'unavailable', '模板目录暂时不可用。');
    }
  };

  app.get('/api/v1/office/templates', (request, reply) => list(request, reply, 'listtemplates'));
  app.get('/api/v1/office/themes', (request, reply) => list(request, reply, 'listthemes'));
  app.get('/api/v1/office/templates/:templateId', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return fail(reply, 401, 'unauthorized');
    const templateId = (request.params as { templateId?: string }).templateId ?? '';
    if (templateId === '' || templateId !== templateId.trim() || templateId.includes(' '))
      return fail(reply, 404, 'not_found', '模板不存在或已不可用。');
    let office: OfficeInvocationPort | undefined;
    try {
      office = options.office();
    } catch {
      office = undefined;
    }
    if (!office) return fail(reply, 503, 'unavailable', DISABLED);
    try {
      const callId = `office-http-${documentDigest(Buffer.from(`${actor.userId}\u0000detail`)).slice(0, 24)}`;
      const payload = await office.invokeWithContext(
        {
          actor,
          installationId: OFFICE_DEPLOYMENT_INSTALLATION,
          callId,
          turnId: callId,
          source: 'human',
          ...applicationOf(request)
        },
        'listtemplates',
        '{}',
        ''
      );
      const templates =
        payload !== null &&
        typeof payload === 'object' &&
        !Array.isArray(payload) &&
        Array.isArray((payload as { templates?: unknown }).templates)
          ? (payload as { templates: Array<{ templateId?: string }> }).templates
          : undefined;
      if (!templates) return fail(reply, 503, 'unavailable', '模板目录暂时不可用。');
      const template = templates.find((item) => item.templateId === templateId);
      if (!template) return fail(reply, 404, 'not_found', '模板不存在或已不可用。');
      return reply.send({ template });
    } catch (error) {
      if (error instanceof OfficeServiceError)
        return fail(reply, STATUS[error.code] ?? 503, error.code, error.message || DISABLED);
      return fail(reply, 503, 'unavailable', '模板目录暂时不可用。');
    }
  });
}

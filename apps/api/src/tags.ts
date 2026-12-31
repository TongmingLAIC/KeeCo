import { assetI18nSchema } from '@keeco/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  PERMISSION_PLATFORM_CATALOG_MANAGE,
  TAGS_ERROR_STATUS,
  TagsError,
  normalizeListQuery,
  type ListQuery,
  type SortKey,
  type SortOrder,
  type Tag,
  type TagsActor,
  type TagsService
} from '@keeco/tags';

/**
 * P21a legacy-interface adapters for the global tag domain: the four POST
 * endpoints of the old tags module. The list envelope is exactly the legacy
 * {data, pagination} shape (plus an additive usageUnavailable disclosure when
 * usage counts could not be fully computed); create answers 201, update and
 * delete 200, delete with {id, status:'deleted'}.
 */

export interface TagsRoutesOptions {
  service: TagsService;
  /** Session→actor mapping from the composition root; null/absent principal
   * resolves to an anonymous actor and the endpoints answer 401. */
  resolveActor?: (request: FastifyRequest) => TagsActor | null;
}

function actorOf(options: TagsRoutesOptions, request: FastifyRequest): TagsActor {
  return options.resolveActor?.(request) ?? { tenantId: '', userId: '' };
}

/** Legacy problem envelope shared with the branding adapters. */
function problem(reply: FastifyReply, request: FastifyRequest, error: TagsError): FastifyReply {
  const status = TAGS_ERROR_STATUS[error.kind];
  const detail = `${error.message} [${error.code}]`;
  return reply.code(status).send({
    type: 'about:blank',
    title: error.message,
    status,
    code: error.code,
    detail,
    error: detail,
    requestId: request.id
  });
}

/** Legacy parseSort: accepts the old camelCase names and the snake keys. */
const SORT_ALIASES: Record<string, SortKey> = {
  '': 'sort_order',
  sort_order: 'sort_order',
  sortOrder: 'sort_order',
  label: 'label',
  type: 'type',
  status: 'status',
  usage_count: 'usage_count',
  usageCount: 'usage_count',
  updated_at: 'updated_at',
  updatedAt: 'updated_at'
};

const ORDER_ALIASES: Record<string, SortOrder> = {
  asc: 'asc',
  ascending: 'asc',
  desc: 'desc',
  descending: 'desc'
};

function parseListQuery(request: FastifyRequest): ListQuery {
  const raw = request.query as Record<string, string | undefined>;
  const page = Math.trunc(Number(raw['page'] ?? '')) || 1;
  const pageSize = Math.trunc(Number(raw['pageSize'] ?? '')) || 10;
  const sort = SORT_ALIASES[raw['sort'] ?? ''] ?? 'sort_order';
  const order = ORDER_ALIASES[raw['order'] ?? ''] ?? (sort === 'sort_order' ? 'asc' : 'desc');
  return normalizeListQuery({
    page,
    pageSize,
    offset: 0,
    ...(raw.id ? { id: raw.id } : {}),
    search: raw['search'] ?? '',
    type: raw['type'] ?? '',
    status: raw['status'] ?? '',
    sort,
    order
  });
}

function tagDto(tag: Tag) {
  return {
    id: tag.id,
    label: tag.label,
    i18n: tag.i18n,
    iconKey: tag.iconKey,
    avatarUrl: tag.avatarUrl,
    badge: tag.badge,
    colorTheme: tag.colorTheme,
    colorHex: tag.colorHex,
    type: tag.type,
    description: tag.description,
    status: tag.status,
    sortOrder: tag.sortOrder,
    usageCount: tag.usageCount,
    createdAt: tag.createdAt.toISOString(),
    updatedAt: tag.updatedAt.toISOString()
  };
}

const createSchema = z.object({
  i18n: assetI18nSchema.optional(),
  label: z.string().min(1).max(200),
  iconKey: z.string().optional(),
  avatarUrl: z.string().optional(),
  badge: z.string().optional(),
  colorTheme: z.string().optional(),
  colorHex: z.string().optional(),
  type: z.string().optional(),
  description: z.string().max(8000).optional(),
  status: z.string().optional(),
  sortOrder: z.number().optional()
});

const updateSchema = createSchema.partial();

const invalidTag = (message: string): TagsError =>
  new TagsError('invalid', 'invalid_tag_input', message);

export function registerTagsRoutes(app: FastifyInstance, options: TagsRoutesOptions): void {
  const { service } = options;

  app.post('/api/v1/tags/list', async (request, reply) => {
    try {
      const query = parseListQuery(request);
      const actor = actorOf(options, request);
      const result = await service.list(actor, query);
      let canManage: boolean | undefined;
      if ((request.query as Record<string, string>).includePermissions === 'true') {
        try {
          await service.authorize(actor, PERMISSION_PLATFORM_CATALOG_MANAGE);
          canManage = true;
        } catch (error) {
          if (!(error instanceof TagsError) || error.kind !== 'forbidden') throw error;
          canManage = false;
        }
      }
      return reply.send({
        data: result.items.map(tagDto),
        ...(canManage !== undefined ? { canManage } : {}),
        pagination: {
          current: query.page,
          pageSize: query.pageSize,
          total: result.total
        },
        ...(result.usageUnavailable && result.usageUnavailable.length > 0
          ? { usageUnavailable: [...result.usageUnavailable] }
          : {})
      });
    } catch (error) {
      if (error instanceof TagsError) return problem(reply, request, error);
      throw error;
    }
  });

  app.post('/api/v1/tags', async (request, reply) => {
    try {
      const parsed = createSchema.safeParse(request.body);
      if (!parsed.success) throw invalidTag('标签载荷无效。');
      const body = parsed.data;
      const tag = await service.create(actorOf(options, request), {
        label: body.label,
        i18n: body.i18n,
        iconKey: body.iconKey ?? '',
        avatarUrl: body.avatarUrl ?? '',
        badge: body.badge ?? '',
        colorTheme: body.colorTheme ?? '',
        colorHex: body.colorHex ?? '',
        type: body.type ?? '',
        description: body.description ?? '',
        status: body.status ?? '',
        sortOrder: body.sortOrder ?? 0
      });
      return reply.code(201).send(tagDto(tag));
    } catch (error) {
      if (error instanceof TagsError) return problem(reply, request, error);
      throw error;
    }
  });

  app.post('/api/v1/tags/update', async (request, reply) => {
    const id = (request.query as Record<string, string | undefined>)['id'] ?? '';
    try {
      if (id.trim() === '') throw invalidTag('标签 ID 是必填项。');
      const parsed = updateSchema.safeParse(request.body);
      if (!parsed.success) throw invalidTag('标签载荷无效。');
      const body = parsed.data;
      const tag = await service.update(actorOf(options, request), id, {
        ...(body.i18n !== undefined ? { i18n: body.i18n } : {}),
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.iconKey !== undefined ? { iconKey: body.iconKey } : {}),
        ...(body.avatarUrl !== undefined ? { avatarUrl: body.avatarUrl } : {}),
        ...(body.badge !== undefined ? { badge: body.badge } : {}),
        ...(body.colorTheme !== undefined ? { colorTheme: body.colorTheme } : {}),
        ...(body.colorHex !== undefined ? { colorHex: body.colorHex } : {}),
        ...(body.type !== undefined ? { type: body.type } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {})
      });
      return reply.send(tagDto(tag));
    } catch (error) {
      if (error instanceof TagsError) return problem(reply, request, error);
      throw error;
    }
  });

  app.post('/api/v1/tags/delete', async (request, reply) => {
    const id = (request.query as Record<string, string | undefined>)['id'] ?? '';
    try {
      if (id.trim() === '') throw invalidTag('标签 ID 是必填项。');
      await service.delete(actorOf(options, request), id);
      return reply.send({ id, status: 'deleted' });
    } catch (error) {
      if (error instanceof TagsError) return problem(reply, request, error);
      throw error;
    }
  });
}

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { MonitorService } from '@keeco/monitor';
import type { ImportRecord, ImportStore, ImportVerdict } from '@keeco/imports';
import {
  ecosystemMarkets,
  inspectEcosystemBundle,
  inspectImport,
  manifestDigest,
  importSources,
  toPluginPackageRegistration
} from '@keeco/imports';
import type { PluginPlatformService } from '@keeco/plugin-platform';

export interface ImportRoutesOptions {
  store: ImportStore;
  monitor: MonitorService;
  /** P10 handoff target; absent disables registerPackage mode. */
  pluginPlatform?: PluginPlatformService | null;
  resolveActor?: (request: FastifyRequest) =>
    | { tenantId: string; userId: string; admin: boolean }
    | Promise<{
        tenantId: string;
        userId: string;
        admin: boolean;
      }>;
}

function toPublic(record: ImportRecord) {
  return {
    importId: record.id,
    source: record.source,
    name: record.name,
    version: record.version,
    manifestDigest: record.manifestDigest,
    status: record.status,
    report: record.report,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString()
  };
}

const ecosystemBodySchema = z.strictObject({
  market: z.enum(ecosystemMarkets),
  owner: z.string().min(1).max(200).optional(),
  slug: z.string().min(1).max(200).optional(),
  version: z.string().min(1).max(40).optional(),
  sourceUrl: z.string().max(1000).optional(),
  license: z.string().min(1).max(120).optional(),
  tags: z.array(z.string().min(1).max(64)).max(32).optional(),
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(500),
        contentBase64: z.string().max(4 * 1024 * 1024),
        mediaType: z.string().max(200).optional()
      })
    )
    .min(1)
    .max(65),
  mode: z.enum(['preview', 'import']).default('preview'),
  registerPackage: z.boolean().default(false)
});

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id, ...extra } });
}

/**
 * S1 import API: static inspection and ledger records only. An 'importable'
 * verdict never implies executable — imported artifacts have no code path into
 * this process until the isolated host exists.
 *
 * POST /api/v1/imports/ecosystem: raw ecosystem bundles (DSH
 * release / SKILL.md markets / MCP descriptor). `preview` inspects without
 * persistence; `import` records the verdict (rejected included — reasons stay
 * queryable); `registerPackage` additionally hands non-rejected packages to
 * the P10 plugin platform as 'untrusted' (tenant-admin only).
 */
export function registerImportRoutes(app: FastifyInstance, options: ImportRoutesOptions): void {
  const { store, monitor } = options;

  app.post('/api/v1/imports/ecosystem', async (request, reply) => {
    const parsed = ecosystemBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return fail(
        reply,
        request,
        400,
        'INVALID_ECOSYSTEM_BUNDLE',
        parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
          .join('; ')
      );
    }
    const body = parsed.data;
    const files = [];
    for (const file of body.files) {
      const content = Buffer.from(file.contentBase64, 'base64');
      if (content.byteLength > 512 * 1024) {
        return fail(reply, request, 400, 'INVALID_ECOSYSTEM_BUNDLE', `文件过大：${file.path}`);
      }
      files.push({
        path: file.path,
        content: new Uint8Array(content),
        ...(file.mediaType !== undefined ? { mediaType: file.mediaType } : {})
      });
    }
    const inspected = inspectEcosystemBundle({
      market: body.market,
      ...(body.owner !== undefined ? { owner: body.owner } : {}),
      ...(body.slug !== undefined ? { slug: body.slug } : {}),
      ...(body.version !== undefined ? { version: body.version } : {}),
      ...(body.sourceUrl !== undefined ? { sourceUrl: body.sourceUrl } : {}),
      ...(body.license !== undefined ? { license: body.license } : {}),
      ...(body.tags !== undefined ? { tags: body.tags } : {}),
      files
    });
    if ('error' in inspected) {
      return fail(reply, request, 400, 'INVALID_ECOSYSTEM_BUNDLE', inspected.error, {
        findings: inspected.findings
      });
    }

    if (body.mode === 'preview') {
      return { report: inspected.report };
    }

    const record = await store.save({
      manifest: inspected.manifest,
      digest: manifestDigest(inspected.manifest),
      report: inspected.report,
      now: new Date()
    });
    monitor.record({
      layer: 'L2',
      level: 'info',
      component: 'imports',
      name: 'import.ecosystem',
      message: `Ecosystem import ${body.market}:${record.name}@${record.version} → ${record.status}`,
      requestId: request.id
    });

    if (!body.registerPackage) {
      return reply.code(200).send(toPublic(record));
    }
    if (record.status === 'rejected') {
      return fail(
        reply,
        request,
        422,
        'ECOSYSTEM_PACKAGE_REJECTED',
        '未通过审核的插件包不会进入安装准入。',
        { report: inspected.report }
      );
    }
    if (!options.pluginPlatform || !options.resolveActor) {
      return fail(reply, request, 503, 'PLUGIN_PLATFORM_DISABLED', '当前节点未提供安装准入服务。');
    }
    const actor = await options.resolveActor(request);
    if (!actor.admin) {
      return fail(reply, request, 403, 'PLUGIN_UNAUTHORIZED', '需要企业管理员权限。');
    }
    try {
      const registered = await options.pluginPlatform.registerPackage(
        toPluginPackageRegistration(inspected.pkg, actor.tenantId)
      );
      return reply.code(200).send({ ...toPublic(record), pluginPackageId: registered.id });
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as { code: unknown }).code === 'plugin_conflict'
      ) {
        return fail(reply, request, 409, 'PLUGIN_CONFLICT', error.message);
      }
      throw error;
    }
  });

  app.post('/api/v1/imports', async (request, reply) => {
    const inspected = inspectImport(request.body);
    if ('error' in inspected) {
      return reply.code(400).send({
        error: {
          code: 'INVALID_MANIFEST',
          message: `清单被拒绝：${inspected.error}`,
          requestId: request.id
        }
      });
    }
    const record = await store.save({
      manifest: inspected.manifest,
      digest: manifestDigest(inspected.manifest),
      report: inspected.report,
      now: new Date()
    });
    monitor.record({
      layer: 'L2',
      level: 'info',
      component: 'imports',
      name: 'import.inspected',
      message: `Import ${record.source}:${record.name}@${record.version} → ${record.status}`,
      requestId: request.id
    });
    return reply.code(200).send(toPublic(record));
  });

  app.get('/api/v1/imports', async (request) => {
    const query = request.query as Record<string, string | undefined>;
    const limit = Math.min(Math.max(Number(query['limit'] ?? 50) || 50, 1), 200);
    const source = importSources.find((candidate) => candidate === query['source']);
    const records = await store.list({ limit, ...(source ? { source } : {}) });
    return { imports: records.map(toPublic) };
  });

  app.get('/api/v1/imports/:importId', async (request, reply) => {
    const { importId } = request.params as { importId: string };
    const record = await store.get({ id: importId });
    if (!record) {
      return reply.code(404).send({
        error: { code: 'IMPORT_NOT_FOUND', message: '未找到该导入记录。', requestId: request.id }
      });
    }
    return toPublic(record);
  });
}

export type { ImportVerdict };

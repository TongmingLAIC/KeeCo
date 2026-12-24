import { CommunityError } from '@keeco/plugins/composition/libraries/community/client';
import { linkeePublicationStatementVersion } from '@keeco/contracts';
import { z } from 'zod';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PUBLIC_SKILL_SOURCE,
  hubRemoteAssetIdPattern,
  SkillError,
  SkillHubError,
  type HubAcquisitionPreview,
  type HubAcquisitionRecord,
  type SkillHubAcquisitionService,
  type SkillHubClient
} from '@keeco/skills';
import {
  type HubTarget,
  type SkillService,
  type SkillArtifactAccess,
  type HubContributionStore,
  exportCommunitySkill,
  hubCompatibilitySchema,
  sha256Digest
} from '@keeco/skills';

/**
 * Skill Hub REST surface (§7.3 of the 2026-10-01 handoff). These are NEW
 * internal endpoints — they are not upstream hub routes. Configured hubs use their upstream asset UUIDs. Public sources use a verified HTTPS URL
 * and entry path, with a digest or repository commit as the approved version. Search is a read; an
 * acquisition (preview/confirm) is a workspace content write. Install state
 * comes from local acquisition receipts, never from remote counters.
 */

export interface SkillHubRouteOptions {
  community?: import('./community-plugin-catalog.js').ResolveCommunity;
  target?: HubTarget;
  contributions?: {
    skills: SkillService;
    artifacts: SkillArtifactAccess;
    store: HubContributionStore;
  };
  /** Per-tenant factories: the hub API key is a tenant credential, so the
   *  client (and its cache) never crosses tenants. null = unconfigured. */
  clientFor: (tenantId: string) => SkillHubClient | null;
  acquisitionsFor: (tenantId: string) => SkillHubAcquisitionService | null;
  /** Sealed credential writer; null = the admin route answers honestly. */
  credentialWriter: {
    save(tenantId: string, sourceKey: string, apiKey: string): Promise<void>;
    remove(tenantId: string, sourceKey: string): Promise<boolean>;
    preview(tenantId: string, sourceKey: string): Promise<string | null>;
  } | null;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => {
    tenantId: string;
    userId: string;
    ownerId?: string | undefined;
    accountId?: string | undefined;
  } | null;
}

const READ = 'workspace.access';
const WRITE = 'workspace.content.manage';

const ERROR_STATUS: Record<string, number> = {
  hub_invalid_request: 400,
  hub_incompatible_platform: 422,
  hub_source_not_configured: 404,
  hub_not_found: 404,
  hub_version_not_found: 404,
  hub_rate_limited: 429,
  hub_payload_too_large: 413,
  hub_package_too_large: 413,
  hub_source_conflict: 409,
  hub_archive_unsafe: 422,
  hub_entry_invalid: 422,
  hub_asset_bounds_exceeded: 422,
  hub_timeout: 504,
  hub_unreachable: 502,
  hub_http_error: 502,
  hub_business_error: 502,
  hub_protocol_error: 502,
  hub_redirect_refused: 502,
  hub_digest_mismatch: 502,
  hub_unauthorized: 502,
  hub_forbidden: 502,
  hub_credential_unavailable: 503,
  hub_artifact_unavailable: 503,
  hub_import_failed: 500
};

function fail(reply: FastifyReply, code: string, message: string, status: number): FastifyReply {
  return reply.code(status).send({ error: { code, message } });
}

function sendHubError(error: unknown, reply: FastifyReply): FastifyReply {
  if (error instanceof CommunityError)
    return fail(reply, 'community_request_failed', error.message, error.status);
  if (error instanceof SkillHubError) {
    if (error.platform) {
      return reply.code(ERROR_STATUS[error.code] ?? 500).send({
        error: { code: error.code, message: error.message, platform: error.platform }
      });
    }
    return fail(reply, error.code, error.message, ERROR_STATUS[error.code] ?? 500);
  }
  if (error instanceof SkillError) {
    const status =
      error.code === 'skill_not_found' || error.code === 'revision_not_found'
        ? 404
        : error.code === 'skill_revoked'
          ? 409
          : 400;
    return fail(reply, error.code, error.message, status);
  }
  return fail(reply, 'hub_unavailable', 'Skill hub service is unavailable.', 503);
}

function acquisitionWire(record: HubAcquisitionRecord, token?: string): Record<string, unknown> {
  return {
    id: record.id,
    ...(token !== undefined ? { token } : {}),
    status: record.status,
    sourceKey: record.sourceKey,
    remoteAssetId: record.remoteAssetId,
    ...(record.publishSource ? { publishSource: record.publishSource } : {}),
    requestedVersion: record.requestedVersion,
    actualVersion: record.actualVersion,
    archiveDigest: record.archiveDigest,
    manifestDigest: record.manifestDigest,
    entryContentDigest: record.entryContentDigest,
    integrity: record.declaredDigest ? 'declared' : record.archiveDigest ? 'snapshot' : null,
    findings: record.findings,
    failure: record.failure,
    installable: record.installable,
    localSkillId: record.localSkillId,
    localRevisionId: record.localRevisionId,
    publicationDigest: record.publicationDigest,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };
}

function previewWire(
  { record, entryHead, files, alreadyInstalled }: HubAcquisitionPreview,
  token?: string
) {
  return {
    ...acquisitionWire(record, token),
    entryHead,
    files,
    alreadyInstalled: alreadyInstalled
      ? {
          skillId: alreadyInstalled.localSkillId,
          revisionId: alreadyInstalled.localRevisionId,
          version: alreadyInstalled.actualVersion
        }
      : null
  };
}

export function registerSkillHubRoutes(app: FastifyInstance, options: SkillHubRouteOptions): void {
  const { clientFor, acquisitionsFor, credentialWriter, authorize, resolveActor } = options;

  const requireActor = async (
    request: FastifyRequest,
    permission: string
  ): Promise<{
    tenantId: string;
    userId: string;
    ownerId?: string | undefined;
    accountId?: string | undefined;
  } | null> => {
    const actor = resolveActor(request);
    if (!actor) return null;
    if (permission !== '' && !(await authorize(actor, permission))) return null;
    return actor;
  };

  const requireClient = (tenantId: string): SkillHubClient => {
    const client = clientFor(tenantId);
    if (client === null)
      throw new SkillHubError('hub_source_not_configured', 'No hub source is configured.');
    return client;
  };

  const requireSourceAccess = async (request: FastifyRequest, sourceKey: string) => {
    if (sourceKey !== 'community' || !options.community) return;
    const linked = await options.community(request);
    if (!linked) throw new CommunityError(403, '请先启用灵玑社区并关联账号。');
    await linked.service.requireMarketAuthorization(linked.actor);
  };

  const requireAcquisitions = (tenantId: string): SkillHubAcquisitionService => {
    const acquisitions = acquisitionsFor(tenantId);
    if (acquisitions === null)
      throw new SkillHubError('hub_source_not_configured', 'Skill hub acquisition is unavailable.');
    return acquisitions;
  };

  const installedIndex = async (
    tenantId: string,
    sourceKey: string
  ): Promise<Map<string, { skillId: string; revisionId: string; version: string | null }>> => {
    const acquisitions = acquisitionsFor(tenantId);
    if (!acquisitions) return new Map();
    const installed = await acquisitions.listInstalled(tenantId);
    const index = new Map<
      string,
      { skillId: string; revisionId: string; version: string | null }
    >();
    for (const { record, skill, revision } of installed) {
      if (record.sourceKey !== sourceKey || !record.localSkillId || !record.localRevisionId)
        continue;
      // A discovery launch must use the installed pin's own lifecycle facts.
      if (
        !skill ||
        skill.status !== 'active' ||
        revision?.id !== record.localRevisionId ||
        revision.status !== 'ready' ||
        revision.revoked
      )
        continue;
      // The owner lists newest receipts first. Older valid installations must
      // remain selectable in history without replacing the discovery launch.
      if (index.has(record.remoteAssetId)) continue;
      index.set(record.remoteAssetId, {
        skillId: record.localSkillId,
        revisionId: record.localRevisionId,
        version: record.actualVersion
      });
    }
    return index;
  };

  // ---- sources / search ----
  app.get('/api/v1/skills/hub/sources', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const client = clientFor(actor.tenantId);
      const sources = client?.listSources() ?? [];
      if (sources.length === 0)
        return fail(reply, 'hub_source_not_configured', 'No hub source is configured.', 404);
      return reply.send({
        data: sources.map((source) => ({
          key: source.key,
          origin: source.origin,
          target: options.target,
          tokenSettingsUrl: source.publishOrigin
            ? new URL('/admin/publish/tokens', source.publishOrigin).toString()
            : null
        }))
      });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.post('/api/v1/skills/hub/search', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const parsed = z
        .strictObject({
          sourceKey: z.string().min(1).max(64),
          uninstalledOnly: z.boolean().optional(),
          page: z.number().int().min(1).max(100_000).optional(),
          rows: z.number().int().min(1).max(1_000).optional(),
          queryInfo: z.string().min(1).max(128).optional(),
          publishSource: z
            .enum(['skillhub', 'clawhub', 'community', 'linkee-kaiwu', 'linkee-zhiyu', 'linkee'])
            .optional(),
          assetTagIds: z.array(z.string().min(1).max(64)).max(20).optional()
        })
        .safeParse(request.body);
      if (!parsed.success)
        return fail(reply, 'hub_invalid_request', 'Search request is invalid.', 400);
      await requireSourceAccess(request, parsed.data.sourceKey);
      const installed = await installedIndex(actor.tenantId, parsed.data.sourceKey);
      const page = await requireClient(actor.tenantId).search(parsed.data.sourceKey, {
        target: options.target,
        ...(parsed.data.uninstalledOnly ? { excludeAssetIds: [...installed.keys()] } : {}),
        page: parsed.data.page,
        rows: parsed.data.rows,
        queryInfo: parsed.data.queryInfo,
        publishSource: parsed.data.publishSource,
        assetTagIds: parsed.data.assetTagIds
      });
      return reply.send({
        data: {
          ...page,
          // Each item carries the source it was found through: the drawer
          // addresses detail/filesystem/preview by the item's own source,
          // and a federated client never has to guess it from context.
          items: page.items.map((item) => ({
            ...item,
            sourceKey: parsed.data.sourceKey,
            installed: installed.get(item.remoteAssetId) ?? null
          }))
        }
      });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.get('/api/v1/skills/hub/:sourceKey/items/:remoteAssetId', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const params = request.params as { sourceKey: string; remoteAssetId: string };
      await requireSourceAccess(request, params.sourceKey);
      const [detail, installed] = await Promise.all([
        requireClient(actor.tenantId).detail(params.sourceKey, params.remoteAssetId),
        installedIndex(actor.tenantId, params.sourceKey)
      ]);
      return reply.send({
        data: {
          ...detail,
          installed: installed.get(params.remoteAssetId) ?? null
        }
      });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.get(
    '/api/v1/skills/hub/:sourceKey/items/:remoteAssetId/filesystem',
    async (request, reply) => {
      try {
        const actor = await requireActor(request, READ);
        if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
        const params = request.params as { sourceKey: string; remoteAssetId: string };
        const query = request.query as { version?: string };
        const version = (query.version ?? '').trim();
        if (version === '')
          return fail(reply, 'hub_invalid_request', 'A concrete version is required.', 400);
        await requireSourceAccess(request, params.sourceKey);
        // The download URL never reaches the browser; acquisition goes
        // through the server-side preview/confirm exchange.
        const view = await requireClient(actor.tenantId).filesystem(
          params.sourceKey,
          params.remoteAssetId,
          version
        );
        return reply.send({
          data: {
            ...view,
            download: {
              kind: view.download.kind,
              digest: view.download.digest,
              bytes: view.download.bytes
            }
          }
        });
      } catch (error) {
        return sendHubError(error, reply);
      }
    }
  );

  app.get('/api/v1/skills/hub/:sourceKey/items/:remoteAssetId/file', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const params = request.params as { sourceKey: string; remoteAssetId: string };
      const query = request.query as { version?: string; path?: string };
      const version = (query.version ?? '').trim();
      const path = (query.path ?? '').trim();
      if (version === '' || path === '')
        return fail(reply, 'hub_invalid_request', 'Version and path are required.', 400);
      await requireSourceAccess(request, params.sourceKey);
      const preview = await requireClient(actor.tenantId).filePreview(
        params.sourceKey,
        params.remoteAssetId,
        version,
        path
      );
      return reply.send({ data: preview });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  // ---- acquisitions ----
  app.get('/api/v1/skills/hub/contributions', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      const ownerId = actor?.accountId ?? actor?.ownerId;
      const input = z.strictObject({ skillId: z.uuid() }).safeParse(request.query);
      if (!input.success) return fail(reply, 'hub_invalid_request', '技能编号无效。', 400);
      if (!actor || !ownerId || !options.contributions)
        return fail(reply, 'hub_forbidden', '无法读取投稿。', 403);
      const linked = await options.community?.(request, 'installed');
      if (!linked) return { review: null };
      const connection = await linked.service.status(linked.actor, false);
      if (!connection.account || connection.reconnectRequired) return { review: null };
      const prior = await options.contributions.store.get(
        actor.tenantId,
        ownerId,
        'community',
        input.data.skillId,
        connection.account.id
      );
      return {
        review: prior
          ? await linked.service.readSubmission(
              linked.actor,
              prior.remoteAssetId,
              prior.version,
              connection.account.id
            )
          : null
      };
    } catch (error) {
      return sendHubError(error, reply);
    }
  });
  app.post('/api/v1/skills/hub/contributions', async (request, reply) => {
    try {
      const actor = await requireActor(request, WRITE);
      const ownerId = actor?.accountId ?? actor?.ownerId;
      if (!actor || !ownerId)
        return fail(
          reply,
          'skill_forbidden',
          'An authenticated account with publication permission is required.',
          403
        );
      if (!options.contributions)
        return fail(reply, 'hub_artifact_unavailable', 'Skill publication is unavailable.', 503);
      const parsed = z
        .strictObject({
          sourceKey: z.string().min(1).max(64),
          token: z.string().min(16).max(4096).optional(),
          skillId: z.string().uuid(),
          revisionId: z.string().uuid(),
          slug: z
            .string()
            .regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/)
            .min(3)
            .max(64),
          version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/),
          changelog: z.string().max(8000),
          compatibility: hubCompatibilitySchema,
          tags: z.array(z.string().trim().min(1).max(32)).min(1).max(12).optional(),
          forkOfSkillId: z.string().uuid().optional(),
          forkOfVersion: z.string().max(128).optional(),
          expectedPublisherId: z.uuid().optional(),
          authorization: z
            .strictObject({
              agreed: z.literal(true),
              statementVersion: z.literal(linkeePublicationStatementVersion)
            })
            .optional(),
          confirm: z.boolean().default(false)
        })
        .safeParse(request.body);
      if (!parsed.success)
        return fail(reply, 'hub_invalid_request', 'Publication fields are invalid.', 400);
      const input = parsed.data;
      if (input.sourceKey === 'community' && input.token)
        return fail(reply, 'community_authorization_required', '请通过灵玑社区授权后投稿。', 403);
      const linked = input.sourceKey === 'community' ? await options.community?.(request) : null;
      if (linked && input.confirm && !input.tags)
        return fail(reply, 'hub_invalid_request', '请至少添加一个社区标签。', 400);
      if (!input.token && !linked)
        return fail(reply, 'community_not_connected', '请先启用灵玑社区并关联账号。', 403);
      if (linked || actor.ownerId) {
        const skill = await options.contributions.skills.getSkill(actor.tenantId, {
          id: input.skillId
        });
        if (skill.createdBy !== actor.userId)
          return fail(reply, 'hub_forbidden', '只能贡献自己创建的技能。', 403);
      }
      const identity = z
        .object({
          user: z.object({ id: z.string().uuid(), username: z.string() }),
          token: z.object({ scopes: z.array(z.string()) }),
          canPublish: z.boolean()
        })
        .parse(
          linked
            ? await linked.service.publish(linked.actor, '/api/keeco/identity')
            : await requireClient(actor.tenantId).publishRequest(
                input.sourceKey,
                input.token!,
                '/api/skills/token/identity'
              )
        );
      if (!identity.canPublish || !identity.token.scopes.includes('skills:publish'))
        return fail(reply, 'hub_forbidden', 'The community token cannot publish skills.', 403);
      const prior = await options.contributions.store.get(
        actor.tenantId,
        ownerId,
        input.sourceKey,
        input.skillId,
        identity.user.id
      );
      if (linked && input.confirm && input.expectedPublisherId !== identity.user.id)
        return fail(reply, 'hub_source_conflict', '关联的社区账号已变更，请重新预览后投稿。', 409);
      const {
        token: _token,
        confirm: _confirm,
        expectedPublisherId: _publisher,
        authorization: _authorization,
        ...requestFields
      } = input;
      const requestDigest = sha256Digest(JSON.stringify(requestFields));
      if (input.confirm && prior?.requestDigest === requestDigest)
        return reply.send({
          data: { ...prior, mode: prior.mode ?? 'update', replayed: true, isListed: false }
        });
      if (
        prior?.version === input.version &&
        prior.requestDigest &&
        prior.requestDigest !== requestDigest
      ) {
        const previous =
          linked &&
          (await linked.service.readSubmission(
            linked.actor,
            prior.remoteAssetId,
            prior.version,
            identity.user.id
          ));
        if (!previous || previous.reviewStatus !== 'rejected')
          throw new SkillHubError(
            'hub_source_conflict',
            'This version was already submitted with different content.'
          );
      }
      const acquisition = await (
        linked ? acquisitionsFor(actor.tenantId) : requireAcquisitions(actor.tenantId)
      )?.acquisitionOfSkill(actor.tenantId, input.skillId);
      let remoteAssetId = prior?.remoteAssetId;
      let slug = prior?.slug ?? input.slug;
      let forkOfSkillId =
        input.forkOfSkillId ??
        (acquisition?.sourceKey === input.sourceKey ? acquisition.remoteAssetId : undefined);
      let forkOfVersion =
        input.forkOfVersion ??
        (forkOfSkillId === acquisition?.remoteAssetId
          ? (acquisition?.actualVersion ?? undefined)
          : undefined);
      if (!prior && forkOfSkillId) {
        const source = linked
          ? await linked.service.skillSource(linked.actor, forkOfSkillId)
          : await requireClient(actor.tenantId).detail(input.sourceKey, forkOfSkillId);
        if (source.stale)
          throw new SkillHubError('hub_unreachable', 'Fresh source ownership is required.');
        if (source.ownerId === identity.user.id) {
          remoteAssetId = source.remoteAssetId;
          slug = source.key ?? slug;
        }
      }
      if (remoteAssetId) {
        forkOfSkillId = undefined;
        forkOfVersion = undefined;
      }
      if (forkOfSkillId && !forkOfVersion)
        return fail(
          reply,
          'hub_invalid_request',
          'The source skill version is required for a fork.',
          400
        );
      const exported = await exportCommunitySkill({
        ...options.contributions,
        tenantId: actor.tenantId,
        skillId: input.skillId,
        revisionId: input.revisionId,
        slug,
        version: input.version
      });
      const mode = remoteAssetId ? 'update' : forkOfSkillId ? 'fork' : 'create';
      if (!input.confirm)
        return reply.send({
          data: {
            mode,
            publisher: identity.user.username,
            ...(linked
              ? {
                  publisherId: identity.user.id,
                  attribution: `KeeCo用户<${linked.actor.subjectId}>`
                }
              : {}),
            slug,
            version: input.version,
            files: exported.files.map((file) => ({
              path: file.path,
              bytes: Buffer.from(file.contentBase64, 'base64').length
            })),
            entryContentDigest: exported.entryContentDigest,
            forkOfSkillId: forkOfSkillId ?? null
          }
        });
      const payload = {
        source: 'upload',
        publishSource: 'community',
        slug,
        version: input.version,
        name: exported.name,
        summary: exported.summary,
        description: exported.description,
        i18n: exported.skill.i18n,
        compatibility: input.compatibility,
        changelog: input.changelog,
        files: exported.files,
        ...(input.tags ? { catalogMetadata: { tags: input.tags } } : {}),
        ...(input.authorization ? { authorization: input.authorization } : {}),
        ...(forkOfSkillId ? { forkOfSkillId, forkOfVersion } : {})
      };
      const idempotencyKey = sha256Digest(
        JSON.stringify([ownerId, identity.user.id, input.skillId, payload])
      ).slice(7);
      const result = z
        .object({
          id: z.string().uuid(),
          key: z.string().optional(),
          slug: z.string().optional(),
          version: z.string(),
          reviewStatus: z.string(),
          isListed: z.boolean().optional()
        })
        .parse(
          linked
            ? await linked.service.publish(
                linked.actor,
                remoteAssetId
                  ? `/api/keeco/skills/versions?id=${encodeURIComponent(remoteAssetId)}`
                  : '/api/keeco/skills',
                { ...payload, idempotencyKey },
                identity.user.id
              )
            : await requireClient(actor.tenantId).publishRequest(
                input.sourceKey,
                input.token!,
                remoteAssetId
                  ? `/api/skills/packages?id=${encodeURIComponent(remoteAssetId)}`
                  : '/api/skills/publish',
                { ...payload, idempotencyKey }
              )
        );
      const saved = await options.contributions.store.save({
        tenantId: actor.tenantId,
        accountId: ownerId,
        sourceKey: input.sourceKey,
        skillId: input.skillId,
        communityUserId: identity.user.id,
        remoteAssetId: result.id,
        slug: result.slug ?? result.key ?? slug,
        version: result.version,
        reviewStatus: result.reviewStatus,
        requestDigest,
        mode
      });
      return reply.code(201).send({ data: { ...saved, mode, isListed: result.isListed === true } });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });
  app.post('/api/v1/skills/hub/updates/check', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      return reply.send({
        data: await requireAcquisitions(actor.tenantId).checkUpdates(actor.tenantId)
      });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });
  app.post('/api/v1/skills/hub/installed/:skillId/uninstall', async (request, reply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      await requireAcquisitions(actor.tenantId).uninstall(
        actor.tenantId,
        (request.params as { skillId: string }).skillId
      );
      return reply.send({ data: { uninstalled: true } });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });
  app.post('/api/v1/skills/hub/public/search', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_forbidden', 'Workspace access is required.', 403);
      const input = z
        .strictObject({
          query: z.string().trim().min(1).max(128),
          page: z.number().int().min(1).max(83).default(1)
        })
        .safeParse(request.body);
      if (!input.success) return fail(reply, 'hub_invalid_request', 'Invalid search query.', 400);
      return {
        data: await requireClient(actor.tenantId).publicSkills.searchRepositories(
          input.data.query,
          input.data.page
        )
      };
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.post('/api/v1/skills/hub/public/preview', async (request, reply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const input = z
        .strictObject({
          url: z.string().url().max(1024),
          entry: z.string().min(1).max(512).optional()
        })
        .safeParse(request.body);
      if (!input.success) return fail(reply, 'hub_invalid_request', 'Invalid public source.', 400);
      const previews = await requireAcquisitions(actor.tenantId).previewPublic({
        ...input.data,
        tenantId: actor.tenantId,
        actorUserId: actor.userId
      });
      return { data: previews.map((p) => previewWire(p)) };
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.post('/api/v1/skills/hub/acquisitions/preview', async (request, reply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const parsed = z
        .strictObject({
          sourceKey: z.string().min(1).max(64),
          remoteAssetId: z.string().min(1).max(1536),
          version: z.string().min(1).max(128)
        })
        .refine((value) =>
          value.sourceKey === PUBLIC_SKILL_SOURCE
            ? /^https:\/\/[^#]+#.+$/.test(value.remoteAssetId)
            : hubRemoteAssetIdPattern.test(value.remoteAssetId)
        )
        .safeParse(request.body);
      if (!parsed.success)
        return fail(reply, 'hub_invalid_request', 'Acquisition preview request is invalid.', 400);
      const preview = await requireAcquisitions(actor.tenantId).preview({
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        sourceKey: parsed.data.sourceKey,
        remoteAssetId: parsed.data.remoteAssetId,
        version: parsed.data.version
      });
      return reply.code(201).send({ data: previewWire(preview, preview.record.token) });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.post('/api/v1/skills/hub/acquisitions', async (request, reply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const batch = z
        .strictObject({ acquisitionIds: z.array(z.string().uuidv7()).min(1).max(32) })
        .safeParse(request.body);
      if (batch.success) {
        const records = await requireAcquisitions(actor.tenantId).confirmMany(
          actor.tenantId,
          actor.userId,
          batch.data.acquisitionIds
        );
        return reply.code(201).send({ data: records.map((record) => acquisitionWire(record)) });
      }
      const parsed = z
        .strictObject({
          acquisitionId: z.string().min(1).max(64).optional(),
          token: z.string().min(1).max(128).optional()
        })
        .safeParse(request.body);
      if (!parsed.success || (!parsed.data.acquisitionId && !parsed.data.token))
        return fail(reply, 'hub_invalid_request', 'An acquisition id or token is required.', 400);
      const record = await requireAcquisitions(actor.tenantId).confirm({
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        acquisitionId: parsed.data.acquisitionId,
        token: parsed.data.token
      });
      return reply.code(201).send({ data: acquisitionWire(record) });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.get('/api/v1/skills/hub/acquisitions/:id', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const id = (request.params as { id: string }).id;
      const record = await requireAcquisitions(actor.tenantId).status(actor.tenantId, id);
      if (!record) return fail(reply, 'hub_not_found', 'Hub acquisition was not found.', 404);
      return reply.send({ data: acquisitionWire(record) });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.get('/api/v1/skills/hub/installed', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const installed = await requireAcquisitions(actor.tenantId).listInstalled(actor.tenantId);
      return reply.send({
        data: installed.map(({ record, skill, revision }) => ({
          acquisitionId: record.id,
          skillName: record.findings.find((finding) => finding.code === 'skill_metadata')?.details
            ?.name,
          sourceKey: record.sourceKey,
          remoteAssetId: record.remoteAssetId,
          version: record.actualVersion,
          archiveDigest: record.archiveDigest,
          skill,
          revisionId: record.localRevisionId,
          revision,
          publicationDigest: record.publicationDigest,
          installedAt: record.updatedAt
        }))
      });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  // ---- credentials (sealed; plaintext never stored or echoed) ----
  app.put('/api/v1/skills/hub/credentials', async (request, reply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const parsed = z
        .strictObject({
          sourceKey: z.string().min(1).max(64),
          apiKey: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/)
        })
        .safeParse(request.body);
      if (!parsed.success)
        return fail(reply, 'hub_invalid_request', 'Credential request is invalid.', 400);
      if (!credentialWriter)
        return fail(reply, 'hub_credential_unavailable', 'Credential storage is unavailable.', 503);
      await credentialWriter.save(actor.tenantId, parsed.data.sourceKey, parsed.data.apiKey);
      return reply.code(204).send();
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.delete('/api/v1/skills/hub/credentials', async (request, reply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const sourceKey = ((request.query as { sourceKey?: string }).sourceKey ?? '').trim();
      if (sourceKey === '')
        return fail(reply, 'hub_invalid_request', 'sourceKey is required.', 400);
      if (!credentialWriter)
        return fail(reply, 'hub_credential_unavailable', 'Credential storage is unavailable.', 503);
      if (!(await credentialWriter.remove(actor.tenantId, sourceKey)))
        return fail(reply, 'hub_not_found', 'No credential is stored for this source.', 404);
      return reply.code(204).send();
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.get('/api/v1/skills/hub/credentials', async (request, reply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const sourceKey = ((request.query as { sourceKey?: string }).sourceKey ?? '').trim();
      if (sourceKey === '')
        return fail(reply, 'hub_invalid_request', 'sourceKey is required.', 400);
      if (!credentialWriter)
        return fail(reply, 'hub_credential_unavailable', 'Credential storage is unavailable.', 503);
      return reply.send({
        data: { sourceKey, masked: await credentialWriter.preview(actor.tenantId, sourceKey) }
      });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  // ---- use facts (client may only attest discovery; backend facts come
  // from real dispatch evidence recorded by the execution authority) ----
  app.get('/api/v1/skills/hub/use-facts', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const query = request.query as Record<string, string | undefined>;
      const useKind = query.useKind;
      if (useKind !== undefined && !['discovered', 'read', 'applied'].includes(useKind))
        return fail(
          reply,
          'hub_invalid_request',
          'useKind must be discovered, read or applied.',
          400
        );
      const limit = Number(query.limit ?? '100');
      if (!Number.isInteger(limit) || limit < 1 || limit > 500)
        return fail(reply, 'hub_invalid_request', 'limit must be an integer in [1, 500].', 400);
      const facts = await requireAcquisitions(actor.tenantId).listUseFacts(actor.tenantId, {
        ...((await authorize(actor, WRITE)) ? {} : { principalUserId: actor.userId }),
        ...(query.skillId ? { skillId: query.skillId } : {}),
        ...(query.sessionId ? { sessionId: query.sessionId } : {}),
        ...(query.runId ? { runId: query.runId } : {}),
        ...(useKind ? { useKind: useKind as 'discovered' | 'read' | 'applied' } : {}),
        limit
      });
      return reply.send({
        data: facts.map((fact) => ({
          id: fact.id,
          principalUserId: fact.principalUserId,
          sessionId: fact.sessionId,
          runId: fact.runId,
          skillId: fact.skillId,
          revisionId: fact.revisionId,
          entryContentDigest: fact.entryContentDigest,
          referenceDigests: fact.referenceDigests,
          useKind: fact.useKind,
          createdAt: fact.createdAt
        }))
      });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });

  app.post('/api/v1/skills/hub/use-facts', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const parsed = z
        .strictObject({
          skillId: z.string().min(1).max(64),
          revisionId: z.string().min(1).max(64).optional(),
          sessionId: z.string().min(1).max(64).optional(),
          // Absent means discovered — the only kind the client may attest.
          useKind: z.literal('discovered').optional()
        })
        .safeParse(request.body);
      if (!parsed.success)
        return fail(
          reply,
          'hub_invalid_request',
          'Only discovery can be attested from the client; read and applied facts are recorded by the backend from real evidence.',
          400
        );
      const result = await requireAcquisitions(actor.tenantId).recordUse({
        tenantId: actor.tenantId,
        principalUserId: actor.userId,
        skillId: parsed.data.skillId,
        revisionId: parsed.data.revisionId ?? null,
        sessionId: parsed.data.sessionId ?? null,
        useKind: 'discovered',
        dedupeKey: `discovered:${actor.userId}:${parsed.data.skillId}:${
          parsed.data.sessionId ?? 'none'
        }`
      });
      return reply.code(result === 'created' ? 201 : 200).send({ data: { result } });
    } catch (error) {
      return sendHubError(error, reply);
    }
  });
}

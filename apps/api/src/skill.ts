import type { ArtifactService } from '@keeco/artifacts';
import type { Principal } from '@keeco/contracts';
import {
  assetLocalization,
  assetLocalizationSchema,
  localizedAsset,
  mergeAssetLocalization
} from '@keeco/contracts';
import { standardInstallationInScope, StandardPluginError } from '@keeco/plugin-platform';
import { refreshOfficeSkillCatalog } from '@keeco/plugins/office/scenario-skills';
import type { SkillPublicationService, SkillService } from '@keeco/plugins/skills';
import {
  MAX_SKILL_ASSET_BYTES,
  sha256Digest,
  SkillError,
  validateNativeSkill,
  validSkillMediaType,
  type SkillAssetMetaRecord,
  type SkillDraftRecord,
  type SkillManifest,
  type SkillRecord,
  type SkillRevisionRecord,
  type SkillRevocationRecord
} from '@keeco/plugins/skills';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { installedSkillCatalog, type InstalledCatalogOptions } from './installed-skill-catalog.js';
import { resolvePluginResourcePrincipal } from './plugin-resources.js';
import { readSkillAssetContent, storeSkillAsset } from './skill-assets.js';
import { z } from 'zod';

/**
 * Skill REST surface — the unified /api/v1 API convention: one path per
 * capability, data scope from the authenticated actor (never a self/center
 * path prefix). The authorization policy permits personal ownership or the
 * directory's workspace.access / workspace.content.manage permissions.
 * The private draft is any authenticated user's
 * own (owner-scoped inside the service). Legacy /api/self/v1/skill paths
 * are thin aliases onto these same handlers.
 * A creator's own skills (/api/v1/skill/personal*) need no management
 * permission: the caller must be signed in and must have made the skill.
 */

export interface SkillRouteOptions extends InstalledCatalogOptions {
  localFiles?: import('./local-resource-directory.js').LocalResourceView;
  authoringPrincipal?: (request: FastifyRequest) => Principal | null;
  prepareCatalog?: (tenantId: string, active: ReadonlySet<string>) => Promise<void>;
  enterpriseSource?: (tenantId: string) => Promise<boolean>;
  artifacts?: ArtifactService | null;
  publications?: SkillPublicationService | null;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

const ERROR_STATUS: Record<string, number> = {
  skill_forbidden: 403,
  invalid_skill: 400,
  invalid_revision: 400,
  invalid_manifest: 400,
  invalid_draft: 400,
  invalid_asset: 400,
  skill_not_found: 404,
  skill_bytes_missing: 422,
  skill_revoked: 409,
  revision_not_found: 404,
  skill_conflict: 409,
  skill_archived: 409,
  skill_key_conflict: 409,
  skill_unavailable: 503
};

const READ = 'workspace.access';
const WRITE = 'workspace.content.manage';

function fail(reply: FastifyReply, code: string, message: string, status: number): FastifyReply {
  return reply.code(status).send({ error: { code, message } });
}

function sendError(error: unknown, reply: FastifyReply): FastifyReply {
  if (error instanceof Error && error.name === 'ZodError')
    return fail(reply, 'invalid_skill', 'Invalid bilingual asset metadata.', 400);
  if (error instanceof SkillError) {
    return fail(reply, error.code, error.message, ERROR_STATUS[error.code] ?? 500);
  }
  return fail(reply, 'skill_unavailable', 'Skill service is unavailable.', 503);
}

function skillWire(skill: SkillRecord, latestPublicationDigest?: string): Record<string, unknown> {
  return {
    id: skill.id,
    tenantId: skill.tenantId,
    ...assetLocalization(skill),
    status: skill.status,
    ...(skill.key !== '' ? { key: skill.key } : {}),
    ...(skill.latestRevisionId ? { latestRevisionId: skill.latestRevisionId } : {}),
    latestRevisionNumber: skill.latestRevisionNumber,
    ...(skill.latestRevisionDigest ? { latestRevisionDigest: skill.latestRevisionDigest } : {}),
    ...(latestPublicationDigest ? { latestPublicationDigest } : {}),
    ...(skill.latestRevisionStatus ? { latestRevisionStatus: skill.latestRevisionStatus } : {}),
    latestRevisionRevoked: skill.latestRevisionRevoked,
    ...(skill.latestOperations.length > 0 ? { operations: skill.latestOperations } : {}),
    createdAt: skill.createdAt.toISOString(),
    updatedAt: skill.updatedAt.toISOString()
  };
}

function revisionWire(revision: SkillRevisionRecord): Record<string, unknown> {
  return {
    id: revision.id,
    skillId: revision.skillId,
    revisionNumber: revision.revisionNumber,
    status: revision.status,
    manifest: revision.manifest,
    ...(revision.manifestDigest ? { manifestDigest: revision.manifestDigest } : {}),
    ...(revision.importedSource ? { importedSource: revision.importedSource } : {}),
    sourceDigest: revision.sourceDigest,
    revoked: revision.revoked,
    createdAt: revision.createdAt.toISOString()
  };
}

function revocationWire(revocation: SkillRevocationRecord): Record<string, unknown> {
  return {
    id: revocation.id,
    revisionId: revocation.revisionId,
    reasonCode: revocation.reasonCode,
    createdAt: revocation.createdAt.toISOString()
  };
}

function draftWire(draft: SkillDraftRecord): Record<string, unknown> {
  return {
    skillId: draft.skillId,
    sourceRef: draft.sourceRef,
    sourceDigest: draft.sourceDigest,
    content: draft.content,
    contentDigest: draft.contentDigest,
    updatedAt: draft.updatedAt.toISOString()
  };
}

function assetWire(asset: SkillAssetMetaRecord): Record<string, unknown> {
  return {
    contentDigest: asset.contentDigest,
    mediaType: asset.mediaType,
    sizeBytes: asset.sizeBytes,
    createdAt: asset.createdAt.toISOString()
  };
}

export function registerSkillRoutes(app: FastifyInstance, options: SkillRouteOptions): void {
  // Asset uploads carry raw textual bodies on their own media types.
  app.addContentTypeParser('text/markdown', { parseAs: 'string' }, (_request, body, done) =>
    done(null, body)
  );
  const { service, authorize, resolveActor } = options;
  const authoringPrincipal = (request: FastifyRequest) => {
    const principal = options.authoringPrincipal?.(request);
    if (options.authoringPrincipal && !principal)
      throw new SkillError('skill_forbidden', 'Authenticated author is required.');
    const target = (request.query as { enterpriseId?: unknown }).enterpriseId;
    const bodyTarget = ((request.body ?? {}) as { enterpriseId?: unknown }).enterpriseId;
    if (
      (bodyTarget !== undefined && bodyTarget !== target) ||
      (target !== undefined && (typeof target !== 'string' || !target))
    )
      throw new SkillError('invalid_skill', 'Skill authoring target is invalid.');
    if (
      target !== undefined &&
      principal &&
      (principal.kind !== 'account' || principal.scope.tenantId !== target)
    )
      throw new SkillError('skill_forbidden', 'The requested authoring scope is unavailable.');
    return principal;
  };

  const requireActor = async (
    request: FastifyRequest,
    permission: string
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      return null;
    }
    if (permission !== '' && !(await authorize(actor, permission))) {
      return null;
    }
    if (permission === WRITE) authoringPrincipal(request);
    return actor;
  };

  const requireService = (): SkillService => {
    if (service === null) throw new SkillError('invalid_skill', 'Skill service is unavailable.');
    return service;
  };

  const canManage = async (actor: { tenantId: string; userId: string }, skill: SkillRecord) =>
    skill.tenantId === actor.tenantId &&
    !skill.createdBy.startsWith('system:') &&
    (await authorize(actor, WRITE));

  const catalogMetadata = async (
    actor: { tenantId: string; userId: string },
    skill: SkillRecord
  ) => {
    let origin = 'unrecorded';
    if (skill.createdBy.startsWith('system:')) origin = 'builtin';
    else if (skill.creation) origin = 'authored';
    else {
      if (skill.latestRevisionId) {
        try {
          const latest = await requireService().getRevision(actor.tenantId, skill.latestRevisionId);
          if (latest.externalSource) origin = 'imported';
        } catch (error) {
          if (!(error instanceof SkillError) || error.code !== 'revision_not_found') throw error;
        }
      }
      // A later manual edit replaces the head with an unmarked revision; the
      // import itself remains a fact of this skill's history.
      if (origin === 'unrecorded' && skill.latestRevisionNumber > 0) {
        try {
          const revisions = await requireService().listRevisions(actor.tenantId, skill.id);
          if (revisions.some((revision) => revision.importedSource)) origin = 'imported';
        } catch (error) {
          if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
        }
      }
    }
    return { origin, createdByCurrentUser: skill.createdBy === actor.userId };
  };

  const requireManage = async (actor: { tenantId: string; userId: string }, id: string) => {
    const skill = await requireService().getSkill(actor.tenantId, { id });
    if (!(await canManage(actor, skill)))
      throw new SkillError('skill_forbidden', '此技能由系统维护，或你没有管理权限。');
  };

  const refreshCatalog = async (actor: { tenantId: string; userId: string }) => {
    const { standard, prepareCatalog } = options;
    if (!prepareCatalog) return;
    const active = new Set<string>();
    if (standard) {
      const principal = {
        tenantId: actor.tenantId,
        subjectId: actor.userId,
        subjectKind: 'user' as const
      };
      for (const { installation, revision } of await standard.installationContext(
        principal,
        'bundle-host'
      )) {
        if (
          installation.scopeKind !== 'user' ||
          installation.scopeId !== actor.userId ||
          !['@keeco/plugins/meeting', '@keeco/plugins/documents'].includes(revision.packageKey)
        )
          continue;
        try {
          await standard.authorizeComponent(
            principal,
            installation.id,
            'host',
            installation.controlVersion,
            revision.digest
          );
          active.add(revision.packageKey);
        } catch (error) {
          if (!(error instanceof StandardPluginError)) throw error;
        }
      }
    }
    await prepareCatalog(actor.tenantId, active);
    if (active.has('@keeco/plugins/documents')) {
      const skills = requireService();
      await refreshOfficeSkillCatalog(
        skills,
        actor.tenantId,
        await skills.listSkills(actor.tenantId)
      );
    }
  };

  // ---- reads ----
  const onList = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      await refreshCatalog(actor).catch((error: unknown) =>
        request.log.warn({ err: error }, 'Installed skill refresh failed')
      );
      const files = await options.localFiles?.(actor);
      if (!(await authorize(actor, READ)))
        return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const skills = await requireService().listSkills(actor.tenantId);
      const available = skills.filter(
        (skill) => !files?.has(skill.id) || files.get(skill.id)?.state === 'available'
      );
      const data = await Promise.all(
        available.map(async (skill) => {
          const disk = files?.get(skill.id);
          const view = (digest?: string) => ({
            ...skillWire(skill, digest),
            ...(disk ? { localPath: disk.path } : {})
          });
          if (
            !options.publications ||
            skill.status !== 'active' ||
            skill.latestRevisionStatus !== 'ready' ||
            skill.latestRevisionRevoked ||
            !skill.latestRevisionId
          )
            return view();
          try {
            // Materialize the immutable publication that candidate resolution consumes.
            // A broken revision remains visible in the catalog but cannot be selected.
            const publication = await options.publications.capture(
              actor.tenantId,
              skill.latestRevisionId
            );
            return view(publication.revisionDigest);
          } catch (error) {
            if (error instanceof SkillError) return view();
            throw error;
          }
        })
      );
      const enterpriseProvided = (await options.enterpriseSource?.(actor.tenantId)) === true;
      return reply.send({
        data: await Promise.all(
          data.map(async (item, index) => ({
            ...item,
            ...(await catalogMetadata(actor, available[index]!)),
            enterpriseProvided,
            canManage: await canManage(actor, available[index]!)
          }))
        )
      });
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onStandardPackageCatalog = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await requireActor(request, READ);
    if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
    if (!options.standard || !(await authorize(actor, 'plugin.read')))
      return reply.send({ data: [] });
    try {
      const standardActor = {
        tenantId: actor.tenantId,
        subjectId: actor.userId,
        subjectKind: 'user' as const
      };
      const revisions = await options.standard.listRevisions(standardActor);
      const heads = new Map<string, (typeof revisions)[number]>();
      for (const revision of revisions) {
        const current = heads.get(revision.packageKey);
        if (!current || revision.sequence > current.sequence)
          heads.set(revision.packageKey, revision);
      }
      const installations = (await options.standard.listInstallations(standardActor)).filter(
        ({ installation }) =>
          standardInstallationInScope(installation, standardActor, options.workspaceId)
      );
      const activePackageIds = new Set<string>();
      for (const { installation, control, revision } of installations) {
        if (
          installation.desiredState === 'enabled' &&
          ['active', 'partially_active'].includes(installation.observedState) &&
          control.phase === 'idle' &&
          control.acquisitions.some(
            (item) =>
              !item.released &&
              item.resourceId !== null &&
              revision.components.some(
                (component) => component.kind === 'agent-skill' && component.id === item.componentId
              )
          )
        ) {
          activePackageIds.add(revision.packageId);
        }
      }
      // An import may be newer than the installed revision. Keep the active
      // exact version visible beside the latest imported catalog head.
      const visible = new Map(
        [...heads.values()].map((revision) => [revision.packageId, revision])
      );
      for (const revision of revisions) {
        if (activePackageIds.has(revision.packageId)) visible.set(revision.packageId, revision);
      }
      const catalogRevisions = [...visible.values()].sort(
        (left, right) =>
          left.packageKey.localeCompare(right.packageKey) ||
          Number(activePackageIds.has(right.packageId)) -
            Number(activePackageIds.has(left.packageId)) ||
          right.sequence - left.sequence
      );
      return reply.send({
        data: await Promise.all(
          catalogRevisions.flatMap((revision) =>
            revision.components
              .filter((component) => component.kind === 'agent-skill')
              .map(async (component) => {
                const metadata = component.descriptor['metadata'];
                const description =
                  metadata &&
                  typeof metadata === 'object' &&
                  !Array.isArray(metadata) &&
                  typeof (metadata as Record<string, unknown>)['description'] === 'string'
                    ? String((metadata as Record<string, unknown>)['description'])
                    : '';
                const bindings = installations
                  .filter(({ installation }) => installation.packageId === revision.packageId)
                  .flatMap(({ installation, control }) =>
                    control.acquisitions
                      .filter(
                        (item) => item.componentId === component.id && item.resourceId !== null
                      )
                      .map((item) => ({ installation, control, item }))
                  );
                const current = bindings.find(
                  ({ installation, control, item }) =>
                    installation.desiredState === 'enabled' &&
                    ['active', 'partially_active'].includes(installation.observedState) &&
                    control.phase === 'idle' &&
                    !item.released
                );
                const binding = current ?? bindings[0];
                const skillRevision =
                  binding?.item.resourceId && service
                    ? await service.getRevision(actor.tenantId, binding.item.resourceId)
                    : null;
                const published =
                  current !== undefined &&
                  skillRevision?.status === 'ready' &&
                  skillRevision.revoked === false;
                const publicationDigest =
                  published && options.standardSkillPublication
                    ? await options.standardSkillPublication(actor.tenantId, current.item.key)
                    : null;
                return {
                  packageId: revision.packageId,
                  packageKey: revision.packageKey,
                  packageDigest: revision.digest,
                  componentId: component.id,
                  ...assetLocalization(component.descriptor['display'] ?? {}),
                  name: component.name,
                  description,
                  version: revision.originalVersion,
                  importedAt: revision.createdAt,
                  availability:
                    published && publicationDigest
                      ? ('published' as const)
                      : ('package-only' as const),
                  ...(publicationDigest ? { publicationDigest } : {}),
                  ...(skillRevision
                    ? { skillId: skillRevision.skillId, revisionId: skillRevision.id }
                    : {})
                };
              })
          )
        )
      });
    } catch (error) {
      if (error instanceof StandardPluginError && error.code === 'unauthorized')
        return reply.send({ data: [] });
      return sendError(error, reply);
    }
  };

  const onDetail = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const id = ((request.query as { id?: string }).id ?? '').trim();
      if (id === '') return fail(reply, 'invalid_skill', 'Skill id is required.', 400);
      const skill = await requireService().getSkill(actor.tenantId, { id });
      if (!skill) return fail(reply, 'skill_not_found', 'Skill not found.', 404);
      return reply.send({
        ...skillWire(skill),
        ...(await catalogMetadata(actor, skill)),
        canManage: await canManage(actor, skill),
        enterpriseProvided: (await options.enterpriseSource?.(skill.tenantId)) === true
      });
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onRevisionList = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const id = ((request.query as { id?: string }).id ?? '').trim();
      if (!id) return fail(reply, 'invalid_skill', 'Skill id is required.', 400);
      const skill = await requireService().getSkill(actor.tenantId, { id });
      const revisions = await requireService().listRevisions(actor.tenantId, skill.id);
      return reply.send({
        data: revisions.map(({ id, revisionNumber }) => ({ id, revisionNumber }))
      });
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onRevisionDetail = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const id = ((request.query as { id?: string }).id ?? '').trim();
      if (id === '') return fail(reply, 'invalid_revision', 'Revision id is required.', 400);
      return reply.send(revisionWire(await requireService().getRevision(actor.tenantId, id)));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onAssetDetail = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const query = request.query as { digest?: string; format?: string; revisionId?: string };
      const digest = (query.digest ?? '').trim();
      if (digest === '') return fail(reply, 'invalid_asset', 'Asset digest is required.', 400);
      if (query.format === 'content' || query.format === 'edit') {
        const editing = query.format === 'edit';
        if (editing || !query.revisionId) {
          const editor = await requireActor(request, WRITE);
          if (!editor) throw new SkillError('skill_forbidden', '需要技能管理权限。');
          if (editing) {
            if (!query.revisionId) throw new SkillError('invalid_revision', '缺少技能版本。');
            const revision = await requireService().getRevision(editor.tenantId, query.revisionId);
            await requireManage(editor, revision.skillId);
          }
        }
        const content = await readSkillAssetContent(
          requireService(),
          options.artifacts,
          actor.tenantId,
          digest,
          query.revisionId,
          editing
        );
        return reply.send({ content });
      }
      const meta = await requireService().getAssetMeta(actor.tenantId, digest);
      if (!meta) return fail(reply, 'skill_not_found', 'Asset not found.', 404);
      return reply.send(assetWire(meta));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  // ---- writes ----
  const onCreate = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const body = (request.body ?? {}) as {
        key?: string;
        name?: string;
        description?: string;
        instruction?: unknown;
      };
      const localization = assetLocalization(body);
      if (body.instruction !== undefined) {
        if (typeof body.instruction !== 'string')
          throw new SkillError('invalid_skill', 'Skill instruction must be text.');
        const principal = authoringPrincipal(request);
        const input = {
          ...localization,
          tenantId: actor.tenantId,
          actor: actor.userId,
          ...(typeof body.key === 'string' ? { key: body.key } : {}),
          name: localization.name ?? '',
          description: localization.description ?? '',
          instruction: body.instruction
        };
        const skill = principal
          ? await requireService().createNativeFromInstruction(principal, input)
          : await requireService().createFromInstruction(input);
        return reply.code(201).send(skillWire(skill));
      }
      const skill = await requireService().createSkill({
        ...localization,
        tenantId: actor.tenantId,
        key: typeof body.key === 'string' ? body.key : '',
        name: localization.name ?? '',
        description: localization.description ?? '',
        actor: actor.userId
      });
      return reply.code(201).send(skillWire(skill));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onDelete = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const id = ((request.query as { id?: string }).id ?? '').trim();
      if (id === '') return fail(reply, 'invalid_skill', 'Skill id is required.', 400);
      await requireManage(actor, id);
      await requireService().archiveSkill(actor.tenantId, id);
      return reply.code(204).send();
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onRevisionCreate = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const id = ((request.query as { id?: string }).id ?? '').trim();
      if (id === '') return fail(reply, 'invalid_skill', 'Skill id is required.', 400);
      const body = (request.body ?? {}) as {
        expectedLatestRevisionId?: string | null;
        manifest?: unknown;
        sourceDigest?: string;
      };
      await requireManage(actor, id);
      const principal = authoringPrincipal(request);
      const manifest = body.manifest as SkillManifest;
      if (manifest?.entry) {
        if (!options.artifacts) throw new SkillError('skill_unavailable', '技能资产存储不可用。');
        for (const digest of new Set([manifest.inputSchemaDigest, manifest.outputSchemaDigest])) {
          if (digest === sha256Digest('{}')) continue;
          const schema = await readSkillAssetContent(
            requireService(),
            options.artifacts,
            actor.tenantId,
            digest
          );
          try {
            JSON.parse(schema);
          } catch {
            throw new SkillError('invalid_manifest', 'Schema 必须是合法 JSON。');
          }
        }
      }
      const input = {
        tenantId: actor.tenantId,
        skillId: id,
        manifest,
        ...(body.expectedLatestRevisionId !== undefined
          ? { expectedLatestRevisionId: body.expectedLatestRevisionId, replayCommittedEdit: true }
          : {}),
        ...(typeof body.sourceDigest === 'string' ? { sourceDigest: body.sourceDigest } : {}),
        actor: actor.userId
      };
      let native = false;
      if (principal) {
        try {
          validateNativeSkill(input.manifest);
          native = true;
        } catch (error) {
          // Broader existing domain authoring keeps its complete content. It
          // receives no native builder proof and cannot enter this store lane.
          if (!(error instanceof SkillError) || error.code !== 'invalid_revision') throw error;
        }
      }
      const { revision } =
        native && principal
          ? await requireService().publishNativeRevision(principal, input)
          : await requireService().publishRevision(input);
      return reply.code(201).send(revisionWire(revision));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onRevisionRevoke = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const id = ((request.query as { id?: string }).id ?? '').trim();
      if (id === '') return fail(reply, 'invalid_revision', 'Revision id is required.', 400);
      const body = (request.body ?? {}) as { reasonCode?: string };
      const revision = await requireService().getRevision(actor.tenantId, id);
      await requireManage(actor, revision.skillId);
      const { revocation } = await requireService().revokeRevision({
        tenantId: actor.tenantId,
        revisionId: id,
        reasonCode: typeof body.reasonCode === 'string' ? body.reasonCode : '',
        actor: actor.userId
      });
      return reply.code(201).send(revocationWire(revocation));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onAssetUpload = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const transport = String(request.headers['content-type'] ?? '')
        .split(';')[0]!
        .trim();
      const mediaType =
        transport === 'application/octet-stream'
          ? (request.query as { mediaType?: string }).mediaType
          : transport;
      if (!mediaType || !validSkillMediaType(mediaType))
        return fail(reply, 'invalid_asset', 'Unsupported skill asset media type.', 400);
      const bytes = request.body;
      if (
        !Buffer.isBuffer(bytes) ||
        !bytes.length ||
        !bytes.equals(Buffer.from(bytes.toString('utf8')))
      )
        return fail(reply, 'invalid_asset', 'A nonempty UTF-8 asset is required.', 400);
      if (!options.artifacts) throw new SkillError('skill_unavailable', '技能资产存储不可用。');
      const meta = await storeSkillAsset(
        options.artifacts,
        requireService(),
        actor,
        bytes,
        mediaType,
        (request.query as { expectedDigest?: string }).expectedDigest
      );
      return reply.code(201).send(assetWire(meta));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  // ---- a creator's own skills ----
  // What a signed-in user makes is theirs to edit. This is authoring, not tenant management, so
  // no management permission is consulted: the checks are the caller's identity and the skill's maker.
  const ownSkillInput = z
    .strictObject({
      name: z.string().trim().min(1).max(200),
      description: z.string().max(2000).default(''),
      instruction: z.string().min(1).max(60000)
    })
    .refine((body) => body.instruction.trim() !== '', {
      path: ['instruction'],
      message: 'Skill instruction is required.'
    });
  const ownRevisionInput = ownSkillInput.extend({
    skillId: z.string().uuid(),
    expectedLatestRevisionId: z.string().uuid().nullable()
  });
  const requireCreator = async (request: FastifyRequest) => {
    const actor = resolveActor(request);
    if (!actor) return null;
    // A host that authenticates authors asks one for a creator's writes as well.
    const principal = options.authoringPrincipal?.(request) ?? null;
    if (options.authoringPrincipal && !principal) return null;
    return { actor, principal };
  };
  const ownInputProblem = (error: z.ZodError) =>
    error.issues[0]?.message ?? 'Skill fields are invalid.';

  const onOwnCreate = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const creator = await requireCreator(request);
      if (!creator)
        return fail(reply, 'skill_forbidden', 'Sign in to create your own skills.', 403);
      const parsed = ownSkillInput.safeParse(request.body ?? {});
      if (!parsed.success) return fail(reply, 'invalid_skill', ownInputProblem(parsed.error), 400);
      const body = parsed.data;
      const input = {
        ...assetLocalization({ name: body.name, description: body.description }),
        tenantId: creator.actor.tenantId,
        actor: creator.actor.userId,
        name: body.name,
        description: body.description,
        instruction: body.instruction
      };
      const skill = creator.principal
        ? await requireService().createNativeFromInstruction(creator.principal, input)
        : await requireService().createFromInstruction(input);
      return reply.code(201).send(skillWire(skill));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onOwnRevise = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const creator = await requireCreator(request);
      if (!creator) return fail(reply, 'skill_forbidden', 'Sign in to edit your own skills.', 403);
      const parsed = ownRevisionInput.safeParse(request.body ?? {});
      if (!parsed.success) return fail(reply, 'invalid_skill', ownInputProblem(parsed.error), 400);
      const body = parsed.data;
      const service = requireService();
      const { tenantId } = creator.actor;
      const skill = await service.getSkill(tenantId, { id: body.skillId });
      if (skill.createdBy !== creator.actor.userId || skill.status !== 'active')
        return fail(reply, 'skill_forbidden', 'Only a skill you made can be edited here.', 403);
      // Another edit, or a creator session, may have published since this one was opened.
      if (skill.latestRevisionId !== body.expectedLatestRevisionId)
        return fail(reply, 'skill_conflict', 'This skill changed. Open it again to edit.', 409);
      const latest = skill.latestRevisionId
        ? await service.getRevision(tenantId, skill.latestRevisionId)
        : null;
      const previous = latest?.manifest as SkillManifest | null | undefined;
      // The editor changes the entry text and the profile. A skill with attached files keeps them.
      if (previous?.entry || previous?.assets?.length)
        return fail(
          reply,
          'invalid_revision',
          'This skill has attached files, which this editor does not change.',
          400
        );
      const profileChanged =
        localizedAsset(skill, 'zh-CN').name.trim() !== body.name ||
        localizedAsset(skill, 'zh-CN').description.trim() !== body.description.trim();
      const profile = profileChanged
        ? assetLocalization({ name: body.name, description: body.description })
        : undefined;
      if (previous?.instructionTemplate === body.instruction) {
        // Nothing new to publish: an unchanged entry never makes a revision.
        if (profile)
          await service.updateProfile({
            ...profile,
            tenantId,
            skillId: skill.id,
            expectedLatestRevisionId: body.expectedLatestRevisionId
          });
        return reply.send(latest ? revisionWire(latest) : {});
      }
      const manifest = {
        ...(profile ? mergeAssetLocalization(skill, profile) : assetLocalization(skill)),
        instructionTemplate: body.instruction,
        // Whatever the maker's earlier revisions declared stays declared.
        inputSchemaDigest: previous?.inputSchemaDigest ?? sha256Digest('{}'),
        outputSchemaDigest: previous?.outputSchemaDigest ?? sha256Digest('{}'),
        operations: previous?.operations?.length ? previous.operations : ['execute'],
        ...(previous?.pluginKeys?.length ? { pluginKeys: previous.pluginKeys } : {}),
        ...(previous?.authoringExecution ? { authoringExecution: previous.authoringExecution } : {})
      } as SkillManifest;
      const input = {
        tenantId,
        skillId: skill.id,
        manifest,
        expectedLatestRevisionId: body.expectedLatestRevisionId,
        ...(profile ? { profile } : {}),
        replayCommittedEdit: true,
        actor: creator.actor.userId
      };
      let native = false;
      if (creator.principal) {
        try {
          validateNativeSkill(manifest);
          native = true;
        } catch (error) {
          // A skill with tools of its own keeps its complete content and needs no builder proof.
          if (!(error instanceof SkillError) || error.code !== 'invalid_revision') throw error;
        }
      }
      const { revision } =
        native && creator.principal
          ? await service.publishNativeRevision(creator.principal, input)
          : await service.publishRevision(input);
      return reply.code(201).send(revisionWire(revision));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  // ---- private draft (any authenticated user; owner-scoped in service) ----
  const onDraftGet = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, '');
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const skillId = ((request.query as { skillId?: string }).skillId ?? '').trim();
      if (skillId === '') return fail(reply, 'invalid_draft', 'Skill id is required.', 400);
      const draft = await requireService().getDraft(actor.tenantId, skillId, actor.userId);
      if (!draft) return fail(reply, 'skill_not_found', 'Draft not found.', 404);
      return reply.send(draftWire(draft));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onDraftPut = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, '');
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const body = (request.body ?? {}) as {
        skillId?: string;
        sourceRef?: string;
        sourceDigest?: string;
        content?: string;
      };
      const draft = await requireService().putDraft({
        tenantId: actor.tenantId,
        skillId: typeof body.skillId === 'string' ? body.skillId : '',
        ownerUserId: actor.userId,
        sourceRef: typeof body.sourceRef === 'string' ? body.sourceRef : '',
        sourceDigest: typeof body.sourceDigest === 'string' ? body.sourceDigest : '',
        content: typeof body.content === 'string' ? body.content : ''
      });
      return reply.send(draftWire(draft));
    } catch (error) {
      return sendError(error, reply);
    }
  };

  const onDraftDelete = async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const actor = await requireActor(request, '');
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const skillId = ((request.query as { skillId?: string }).skillId ?? '').trim();
      if (skillId === '') return fail(reply, 'invalid_draft', 'Skill id is required.', 400);
      if (!(await requireService().discardDraft(actor.tenantId, skillId, actor.userId)))
        return fail(reply, 'skill_not_found', 'Draft not found.', 404);
      return reply.code(204).send();
    } catch (error) {
      return sendError(error, reply);
    }
  };

  // ---- unified /api/v1 surface ----
  app.get('/api/v1/skill', onList);
  app.get('/api/v1/skill/installed', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      requireService();
      const catalog = await installedSkillCatalog(
        options,
        actor,
        resolvePluginResourcePrincipal(request),
        await authorize(actor, 'plugin.read')
      );
      if (!(await authorize(actor, READ)))
        return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      return reply.send(catalog);
    } catch (error) {
      return sendError(error, reply);
    }
  });
  app.get('/api/v1/skill/installed/document', async (request, reply) => {
    try {
      const actor = await requireActor(request, READ);
      if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      const query = z
        .object({ skillId: z.uuid(), revisionId: z.uuid(), acquisitionId: z.uuid().optional() })
        .safeParse(request.query);
      if (!query.success) return fail(reply, 'invalid_revision', 'Invalid skill version.', 400);

      const { skillId, revisionId, acquisitionId } = query.data;
      const skills = requireService();
      const [skill, revision, receipt] = await Promise.all([
        skills.getSkill(actor.tenantId, { id: skillId }),
        skills.getRevision(actor.tenantId, revisionId),
        acquisitionId
          ? options.acquisitionsFor?.(actor.tenantId)?.status(actor.tenantId, acquisitionId)
          : undefined
      ]);
      const installed = acquisitionId
        ? receipt?.status === 'installed' &&
          receipt.localSkillId === skillId &&
          receipt.localRevisionId === revisionId &&
          !!receipt.publicationDigest
        : skill.createdBy === actor.userId &&
          skill.key.startsWith('github.') &&
          !!revision.importedSource;
      if (
        !installed ||
        skill.status !== 'active' ||
        revision.skillId !== skill.id ||
        revision.status !== 'ready' ||
        revision.revoked ||
        revision.externalSource
      )
        return fail(reply, 'skill_not_found', 'Installed skill version not found.', 404);

      const document = await skills.readInstruction(actor.tenantId, revisionId);
      if (!(await authorize(actor, READ)))
        return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
      return reply.header('cache-control', 'private, no-store').send({ content: document.text });
    } catch (error) {
      return sendError(error, reply);
    }
  });
  app.get('/api/v1/skill/standard-packages', onStandardPackageCatalog);
  app.get('/api/v1/skill/detail', onDetail);
  app.post('/api/v1/skill', onCreate);
  app.post('/api/v1/skill/profile', async (request, reply) => {
    try {
      const actor = await requireActor(request, WRITE);
      if (!actor)
        return fail(reply, 'skill_forbidden', 'Skill management permission is required.', 403);
      const id = ((request.query as { id?: string }).id ?? '').trim();
      const body = (request.body ?? {}) as Record<string, unknown>;
      await requireManage(actor, id);
      const localization = assetLocalizationSchema.parse(body);
      const skill = await requireService().updateProfile({
        tenantId: actor.tenantId,
        skillId: id,
        ...localization
      });
      return reply.send({ ...skillWire(skill), canManage: await canManage(actor, skill) });
    } catch (error) {
      return sendError(error, reply);
    }
  });
  app.post('/api/v1/skill/delete', onDelete);
  app.get('/api/v1/skill/revisions', onRevisionList);
  app.post('/api/v1/skill/revisions', onRevisionCreate);
  app.post('/api/v1/skill/personal', onOwnCreate);
  app.post('/api/v1/skill/personal/revisions', onOwnRevise);
  app.get('/api/v1/skill/revisions/detail', onRevisionDetail);
  app.post('/api/v1/skill/revisions/revocations', onRevisionRevoke);
  app.post(
    '/api/v1/skill/revisions/:id/publication-revisions',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1 } }
        },
        body: { type: 'object', additionalProperties: false, properties: {} }
      }
    },
    async (request, reply) => {
      try {
        const actor = resolveActor(request);
        if (!actor) return fail(reply, 'skill_unauthorized', 'Authentication is required.', 401);
        if (!(await authorize(actor, READ)))
          return fail(reply, 'skill_forbidden', 'Workspace access is required.', 403);
        if (!options.publications)
          return fail(reply, 'skill_unavailable', 'Skill publication service is unavailable.', 503);
        const id = (request.params as { id: string }).id;
        const revision = await options.publications.capture(actor.tenantId, id);
        return reply.code(201).send({
          skillId: revision.skillId,
          revisionId: revision.revisionId,
          revisionDigest: revision.revisionDigest
        });
      } catch (error) {
        return sendError(error, reply);
      }
    }
  );
  void app.register(async (uploads) => {
    // Scope raw parsing to this single route, including legacy JSON asset uploads.
    uploads.removeAllContentTypeParsers();
    uploads.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: MAX_SKILL_ASSET_BYTES },
      (_req, body, done) => done(null, body)
    );
    uploads.post('/api/v1/skill/assets', { bodyLimit: MAX_SKILL_ASSET_BYTES }, onAssetUpload);
  });
  app.get('/api/v1/skill/assets/detail', onAssetDetail);
  app.get('/api/v1/skill/draft', onDraftGet);
  app.post('/api/v1/skill/draft', onDraftPut);
  app.delete('/api/v1/skill/draft', onDraftDelete);

  // ---- legacy self-surface aliases (pure path mapping, same handlers) ----
  app.get('/api/self/v1/skill', onList);
  app.get('/api/self/v1/skill/detail', onDetail);
  app.get('/api/self/v1/skill/revisions/detail', onRevisionDetail);
  app.get('/api/self/v1/skill/assets/detail', onAssetDetail);
  app.get('/api/self/v1/skill/draft', onDraftGet);
  app.post('/api/self/v1/skill/draft', onDraftPut);
}

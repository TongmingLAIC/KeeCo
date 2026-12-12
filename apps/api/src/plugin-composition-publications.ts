import type { ArtifactService } from '@keeco/artifacts';
import {
  assertLiteralCompositionConfig,
  compositionArtifactVerifier,
  cordisHost,
  executionCompositionScope,
  lockProfile,
  SqlCompositionPublicationStore,
  resolveProfile,
  type CompositionEntry,
  type CompositionOwnerClaim
} from '@keeco/plugins';
import { postgresEngine } from '@keeco/storage';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  allowedQuery,
  assertTenantContext,
  pluginFail,
  PluginHttpError,
  pluginProblem
} from './plugin-http.js';

export interface CompositionPublicationRoutesOptions {
  pool: Pool;
  artifacts: ArtifactService | null;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  /** Must be the exact owner used by this API process's Run admission and dispatch. */
  admissionOwnerFor?: (
    scope: string,
    publicationId: string
  ) => Promise<CompositionOwnerClaim | null>;
}

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const workspaceId = z.string().trim().min(1).max(128);
const entry = z.strictObject({
  id: z.string().min(1).max(160),
  name: z.string().min(1).max(200),
  config: z
    .unknown()
    .superRefine((value, ctx) => {
      try {
        assertLiteralCompositionConfig(value);
      } catch {
        ctx.addIssue({
          code: 'custom',
          message: 'Executable expressions are not allowed in publication JSON'
        });
      }
    })
    .optional(),
  disabled: z.boolean().optional(),
  isolate: z.record(z.string().min(1), z.union([z.literal(true), z.string().min(1)])).optional()
});
const artifact = z.strictObject({
  name: z.string().min(1).max(200),
  version: z.string().min(1).max(80),
  digest,
  artifactId: z.string().min(1).max(200)
});
const saveBody = z.strictObject({
  entries: z.array(entry).min(1).max(128),
  deployment: z.strictObject({
    apiEntryIds: z.array(z.string().min(1).max(160)).min(1).max(128),
    workerEntryIds: z.array(z.string().min(1).max(160)).min(1).max(128)
  }),
  artifacts: z.array(artifact).min(1).max(128)
});
const publishBody = z.strictObject({
  workspaceId,
  publicationId: digest,
  expectedGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
});

/** The market's execution release control plane, backed by the same Worker admission pointer. */
export function registerPluginCompositionPublicationRoutes(
  app: FastifyInstance,
  options: CompositionPublicationRoutesOptions
): void {
  void app.register(async (scope) => {
    scope.setErrorHandler((error, request, reply) => {
      if (error instanceof PluginHttpError) return pluginProblem(reply, request, error);
      throw error;
    });
    const store = new SqlCompositionPublicationStore(
      postgresEngine(options.pool, { detached: true })
    );
    const verifyArtifact = options.artifacts
      ? compositionArtifactVerifier(options.artifacts)
      : null;
    const requireManager = async (request: FastifyRequest) => {
      const actor = options.resolveActor(request);
      if (!actor)
        throw new PluginHttpError(
          401,
          'plugin_management_permission_denied',
          'Authentication is required.'
        );
      assertTenantContext(request, actor.tenantId);
      if (!(await options.authorize(actor, 'tenant.manage'))) throw pluginFail.denied();
      return actor;
    };

    scope.get('/api/v1/runtime-compositions/publications/head', async (request) => {
      const actor = await requireManager(request);
      const query = allowedQuery(request, ['tenantId', 'workspaceId']);
      const parsed = workspaceId.safeParse(query['workspaceId']);
      if (!parsed.success) throw pluginFail.invalid('A workspace ID is required.');
      return store.head(executionCompositionScope(actor.tenantId, parsed.data));
    });

    scope.post('/api/v1/runtime-compositions/publications', async (request, reply) => {
      const actor = await requireManager(request);
      if (!verifyArtifact) throw pluginFail.notConfigured();
      const parsed = saveBody.safeParse(request.body);
      if (!parsed.success) throw pluginFail.invalid('Invalid composition publication.');
      let locked;
      try {
        const profile = resolveProfile(
          [
            {
              id: '@keeco/execution-publication',
              version: '1.0.0',
              entries: parsed.data.entries as readonly CompositionEntry[],
              peers: cordisHost
            }
          ],
          cordisHost
        );
        locked = lockProfile(
          { ...profile, deployment: parsed.data.deployment },
          parsed.data.artifacts.map((pin) => ({ ...pin, tenantId: actor.tenantId }))
        );
      } catch {
        throw pluginFail.invalid('The composition entries and artifact pins do not match.');
      }
      try {
        for (const pin of locked.artifacts) await verifyArtifact(pin);
      } catch {
        throw pluginFail.conflict('Executable artifact bytes failed verification.');
      }
      try {
        await store.save(locked);
      } catch (cause) {
        if (cause instanceof Error && cause.message.includes('Executable artifact'))
          throw pluginFail.conflict('Executable artifact metadata changed.');
        throw cause;
      }
      return reply.code(201).send({
        publicationId: locked.publicationId,
        profileId: locked.id,
        state: 'stored'
      });
    });

    scope.post('/api/v1/runtime-compositions/publications/publish', async (request) => {
      const actor = await requireManager(request);
      if (!verifyArtifact) throw pluginFail.notConfigured();
      const parsed = publishBody.safeParse(request.body);
      if (!parsed.success) throw pluginFail.invalid('Invalid composition publication command.');
      const profile = await store.get(parsed.data.publicationId);
      if (
        !profile ||
        profile.artifacts.length === 0 ||
        profile.artifacts.some((pin) => pin.tenantId !== actor.tenantId)
      )
        throw pluginFail.notFound();
      const executionScope = executionCompositionScope(actor.tenantId, parsed.data.workspaceId);
      const apiOwner = await options.admissionOwnerFor?.(executionScope, profile.publicationId);
      if (
        !apiOwner ||
        apiOwner.role !== 'api' ||
        apiOwner.scope !== executionScope ||
        apiOwner.publicationId !== profile.publicationId ||
        !(await store.isReady(apiOwner, new Date()))
      )
        throw pluginFail.conflict('The API admission owner has not prepared this release.');
      let head;
      try {
        head = await store.publish(
          executionScope,
          parsed.data.expectedGeneration,
          profile.publicationId,
          verifyArtifact,
          apiOwner
        );
      } catch (cause) {
        if (cause instanceof Error && cause.message.includes('no ready execution owner'))
          throw pluginFail.conflict('The release has no ready execution owner.');
        if (cause instanceof Error && cause.message.includes('no ready API admission owner'))
          throw pluginFail.conflict('The API admission owner has not prepared this release.');
        if (cause instanceof Error && cause.message.includes('Executable artifact'))
          throw pluginFail.conflict('Executable artifact bytes failed verification.');
        throw cause;
      }
      if (!head) throw pluginFail.conflict('The composition pointer changed.');
      return head;
    });
  });
}

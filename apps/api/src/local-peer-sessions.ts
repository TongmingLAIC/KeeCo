import { peerSessionActivities, peerSessionOverview } from './peer-session-overview.js';
import { peerSessionComposer, type PeerSessionCatalog } from './peer-session-composer.js';
import { createPeerSession } from './peer-session-creation.js';
import type { localPeerProjectNavigation } from './project-navigation.js';
import {
  registerSessionSurfaceRoutes,
  type SessionSurfaceRouteOptions
} from './session-surfaces.js';
import type { ProjectApplicationGuard } from '@keeco/plugins/projects';
import { PeerSessionAttachments } from './peer-session-attachments.js';
import {
  sessionApplicationFailureOf,
  SessionApplicationUnavailable
} from './session-application-policy.js';
import { peerSessionActions } from './peer-session-permissions.js';
import type { DocumentHostAttachments } from './document-attachments.js';
import {
  PEER_SESSION_DIRECTORY_MAX_BYTES,
  type PeerSessionAttachmentOperation
} from '@keeco/contracts';
import { registerSessionQuestionRoutes } from './session-members.js';
import { registerRunRoutes, type RunRoutesOptions } from './runs.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import {
  PeerSessions,
  peerSessionOperation,
  type ConnectedPeerSessions,
  type PeerConnectionsCore,
  type PeerSessionBinding
} from '@keeco/connections';
import { PeerTrustError } from '@keeco/identity';
import {
  effectiveRole,
  roleAllows,
  SqliteSessionPeerAccess,
  SessionEventReader,
  SessionItemProjection,
  SessionPreviewHub,
  type SessionSqliteDatabase,
  type SessionProjectionStore
} from '@keeco/session';
import { registerSessionRoutes, type SessionRouteOptions } from './sessions.js';
import { registerSessionEventRoutes, type SessionEventRouteOptions } from './session-events.js';
import { SESSION_PROJECT_FILE_PREFIX } from '@keeco/contracts';
import type { PeerSessionProjectFiles } from './peer-session-project-files.js';

/** Private invocation of the original route handlers. No socket, cookies or arbitrary routing. */
export async function localPeerSessions(deps: {
  peer: PeerConnectionsCore;
  projectApplication?: ProjectApplicationGuard;
  projectNavigation?: ReturnType<typeof localPeerProjectNavigation>;
  projectFiles?: PeerSessionProjectFiles;
  resources?: SessionSurfaceRouteOptions['resources'];
  withFileRead<T>(
    actor: { tenantId: string; userId: string },
    read: () => Promise<T>,
    validate: () => Promise<void>
  ): Promise<T>;
  attachments?: DocumentHostAttachments;
  catalog?: PeerSessionCatalog;
  clouds?: ConnectedPeerSessions;
  db: SessionSqliteDatabase;
  routes: SessionRouteOptions;
  runs?: RunRoutesOptions;
  questions?: NonNullable<RunRoutesOptions['genui']>;
  events?: SessionEventRouteOptions;
  actor(): Promise<{ tenantId: string; userId: string; ownerId?: string } | null>;
  authority(
    ownerId: string
  ): Promise<ReturnType<NonNullable<SessionRouteOptions['authorityCeiling']>['factsOf']>>;
}) {
  type Invocation = {
    actor: { tenantId: string; userId: string };
    binding?: PeerSessionBinding;
    resourceAudience?: 'members' | 'editors';
    authority: Awaited<ReturnType<typeof deps.authority>>;
  };
  const current = new AsyncLocalStorage<Invocation>();
  const app = Fastify({ logger: false, bodyLimit: 32768 });
  const drafts = new SqliteSessionPeerAccess(deps.db);
  await drafts.initialize();
  const attachments = deps.attachments
    ? new PeerSessionAttachments(deps.db, deps.attachments, deps.routes.application)
    : undefined;
  await attachments?.initialize();
  const { authorityCeiling: _authorityCeiling, ...routes } = deps.routes;
  registerSessionRoutes(app, {
    ...routes,
    resolveActor: () => current.getStore()?.actor ?? null,
    authorityCeiling: {
      factsOf: () =>
        current.getStore()?.authority ?? {
          ok: false,
          code: 'authority_subject_unknown',
          message: 'authority facts unresolved'
        }
    },
    requestEvidence: () => {
      const binding = current.getStore()?.binding;
      return binding ? { peerAccess: binding } : {};
    }
  });
  const resources = deps.resources;
  if (resources)
    registerSessionSurfaceRoutes(app, {
      resources,
      workspaceId: routes.workspaceId,
      resolveActor: () => current.getStore()?.actor ?? null,
      peerResourceRead: {
        ...(deps.projectFiles ? { projectFiles: deps.projectFiles } : {}),
        audience: () => current.getStore()?.resourceAudience,
        withAccess(resourceId, read) {
          const invocation = current.getStore();
          if (!invocation?.binding || !routes.application)
            throw new PeerTrustError('peer_not_authorized');
          const { actor, binding } = invocation;
          return routes.application.withPermissions(actor, ['sessions.read'], () =>
            resourceId &&
            !resourceId.startsWith('document:') &&
            !resourceId.startsWith(SESSION_PROJECT_FILE_PREFIX)
              ? deps.withFileRead(actor, read, () =>
                  resources.assertAccess(
                    actor,
                    { type: 'human', id: actor.userId },
                    binding.sessionId,
                    'session.read'
                  )
                )
              : read()
          );
        }
      }
    });
  registerSessionEventRoutes(app, {
    store: routes.store as typeof routes.store & SessionProjectionStore,
    reader: new SessionEventReader({ store: routes.store }),
    projection: new SessionItemProjection({
      store: routes.store as typeof routes.store & SessionProjectionStore
    }),
    hub: new SessionPreviewHub(),
    ...deps.events,
    resolveActor: () => current.getStore()?.actor ?? null
  });
  if (deps.runs)
    registerRunRoutes(app, {
      ...deps.runs,
      bindInteractions: !(deps.runs.genui || deps.runs.interactionOwner),
      principalOf: () => {
        const invocation = current.getStore();
        const owner = invocation?.actor;
        return owner && invocation.binding
          ? {
              tenantId: owner.tenantId,
              workspaceId: routes.workspaceId,
              subject: { kind: 'user', id: owner.userId },
              source: 'peer-device',
              peerAccess: invocation.binding,
              delegatedBy: null
            }
          : null;
      }
    });
  if (deps.questions)
    registerSessionQuestionRoutes(app, {
      genui: deps.questions,
      workspaceId: routes.workspaceId,
      resolveActor: () => current.getStore()?.actor ?? null
    });
  await app.ready();
  const actor = async () => {
    const value = await deps.actor();
    if (!value?.ownerId) throw new PeerTrustError('peer_local_auth_required', 401);
    const configured = await deps.peer.trust.configured();
    if (!configured || configured.device.ownerId !== value.ownerId)
      throw new PeerTrustError('peer_local_auth_required', 401);
    return { ...value, ownerId: value.ownerId };
  };
  const accountActions = async (
    owner: Awaited<ReturnType<typeof actor>>,
    id: string,
    native: boolean
  ) => {
    const role = effectiveRole(
      await routes.store.listMemberships(owner, id),
      'human',
      owner.userId
    );
    return role ? peerSessionActions(role, native, Boolean(attachments)) : [];
  };
  const application = routes.application;
  const peer = new PeerSessions(
    deps.peer,
    {
      attachmentsAvailable: Boolean(attachments),
      account: {
        async create(pair, commandKey, projectId) {
          const owner = await actor();
          if (!application || !deps.db.withCommitGuard)
            throw new PeerTrustError('peer_operation_unavailable', 503);
          const authority = await deps.authority(owner.ownerId);
          if (!authority.ok) throw new PeerTrustError('peer_not_authorized');
          const guard = {
            sql: `SELECT p.id FROM identity_peer_pairings p
              JOIN identity_peer_devices d ON d.id=p.local_device_id
              JOIN host_owners h ON h.owner_id=d.owner_id
              JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
              WHERE p.id=? AND p.local_device_id=? AND p.peer_device_id=? AND p.peer_fingerprint=?
              AND p.state='paired' AND p.acknowledged=1 AND p.revocation_pending=0 AND p.use_owner_sessions=1
              AND h.owner_id=? AND h.tenant_id=? AND h.owner_user_id=?`,
            params: [
              pair.id,
              pair.localDeviceId,
              pair.peerDeviceId,
              pair.peerFingerprint,
              owner.ownerId,
              owner.tenantId,
              owner.userId
            ],
            expectRows: 1
          };
          const projects = deps.projectApplication;
          try {
            return await deps.db.withCommitGuard([guard], () =>
              application.withPermissions(owner, ['sessions.read'], () =>
                current.run({ actor: owner, authority }, () =>
                  createPeerSession(
                    app,
                    routes,
                    owner,
                    {
                      pairingId: pair.id,
                      sourceDeviceId: pair.peerDeviceId,
                      commandKey,
                      projectId
                    },
                    projects
                      ? (task) => projects.withPermissions(owner, ['projects.read'], task)
                      : undefined
                  )
                )
              )
            );
          } catch (error) {
            const denied = sessionApplicationFailureOf(error);
            if (denied) throw new PeerTrustError(denied.code, denied.status);
            throw error;
          }
        },
        async list(cursor, includeContext, includeCreate, includeMetadata, includeComposer) {
          const owner = await actor();
          if (!application) throw new SessionApplicationUnavailable();
          return application.withPermissions(owner, ['sessions.read'], async () => {
            const page = await routes.store.listSessions(
              { tenantId: owner.tenantId, workspaceId: routes.workspaceId },
              owner.userId,
              { historyOnly: true, limit: 64, ...(cursor ? { cursor } : {}) }
            );
            const ids = page.sessions.map((session) => session.id);
            const native = ids.length
              ? await routes.nativeSources?.sources(owner, 'session', ids)
              : undefined;
            const projectApplication = deps.projectApplication;
            const overview = includeContext
              ? await peerSessionOverview(routes, deps.events, owner, page.sessions, {
                  withProjectRead: projectApplication
                    ? (read) => projectApplication.withPermissions(owner, ['projects.read'], read)
                    : undefined,
                  projectNavigation: deps.projectNavigation,
                  includeMetadata,
                  includeProjects: !cursor
                })
              : undefined;
            const sessions = await Promise.all(
              page.sessions.map(async (session) => ({
                id: session.id,
                title: session.title,
                lifecycle: session.lifecycle,
                updatedAt: session.updatedAt.toISOString(),
                ...overview?.sessions[session.id],
                actions: await accountActions(owner, session.id, Boolean(native?.[session.id]))
              }))
            );
            let canCreateSession = false;
            if (includeCreate) {
              try {
                canCreateSession = await application.withPermissions(
                  owner,
                  ['sessions.create'],
                  async () => true
                );
              } catch (error) {
                if (!sessionApplicationFailureOf(error)) throw error;
              }
            }
            const directory = {
              ...(includeCreate ? { canCreateSession } : {}),
              sessions: sessions.filter((session) => session.actions.includes('read')),
              nextCursor: page.nextCursor
            };
            if (includeContext && includeComposer && !cursor) {
              const composer = await peerSessionComposer(
                overview?.projects ? { ...directory, projects: [] } : directory,
                application,
                owner,
                deps.catalog,
                {
                  attachments: Boolean(attachments),
                  projectCreation: canCreateSession && Boolean(overview?.projects)
                }
              );
              const current = await actor();
              if (
                current.ownerId !== owner.ownerId ||
                current.tenantId !== owner.tenantId ||
                current.userId !== owner.userId
              )
                throw new PeerTrustError('peer_not_authorized');
              Object.assign(directory, composer);
            }
            if (!overview?.projects) return directory;
            let bytes = Buffer.byteLength(JSON.stringify({ ...directory, projects: [] }));
            const projects = [];
            for (const project of overview.projects) {
              bytes += Buffer.byteLength(JSON.stringify(project)) + 1;
              if (bytes > PEER_SESSION_DIRECTORY_MAX_BYTES) break;
              projects.push(project);
            }
            return { ...directory, projects };
          });
        },
        async actions(id) {
          const owner = await actor();
          const session = await routes.store.getSession(owner, id);
          if (!session || session.lifecycle === 'tombstoned') return [];
          const native = await routes.nativeSources?.sources(owner, 'session', [id]);
          return accountActions(owner, id, Boolean(native?.[id]));
        }
      },
      async validate(ids, actions) {
        const owner = await actor();
        if (actions?.includes('input.submit') && routes.nativeSources) {
          const native = await routes.nativeSources.sources(owner, 'session', ids);
          if (ids.some((id) => native[id])) throw new PeerTrustError('peer_resource_denied');
        }
        for (const id of ids) {
          const session = await routes.store.getSession(owner, id);
          const members = await routes.store.listMemberships(owner, id);
          const role = effectiveRole(members, 'human', owner.userId);
          if (
            !session ||
            session.lifecycle === 'tombstoned' ||
            !role ||
            !roleAllows(role, 'session.read') ||
            actions?.some(
              (action) =>
                !roleAllows(
                  role,
                  action === 'read'
                    ? 'session.read'
                    : action === 'approval.respond'
                      ? 'interaction.respond'
                      : action === 'attachment.submit'
                        ? 'input.submit'
                        : action
                )
            )
          )
            throw new PeerTrustError('peer_resource_denied');
        }
      },
      async request(request, binding, includeActivity, resourceAudience) {
        return drafts.guard(binding, peerSessionOperation(request), async () => {
          const owner = await actor();
          const accountAccess = binding.grantId === binding.pairingId;
          if (request.method === 'POST')
            await deps.db.query(
              `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
        VALUES(?,?,'host',?,'peer.session.request','session',?,?,?)`,
              [
                owner.tenantId,
                owner.userId,
                binding.deviceId,
                binding.sessionId,
                JSON.stringify({
                  source: 'peer-device',
                  binding,
                  path: request.path,
                  phase: 'authorized'
                }),
                new Date().toISOString()
              ]
            );
          if (
            !accountAccess &&
            request.path === `/api/v1/sessions/${request.sessionId}/controls` &&
            (request.body as { action?: string })?.action === 'cancel_queued'
          ) {
            const inputId = (request.body as { inputId: string }).inputId;
            const row = (
              await deps.db.query(
                `SELECT 1 FROM session_inputs WHERE id=? AND session_id=? AND tenant_id=?
          AND json_extract(authority_ceiling,'$.peerAccess.deviceId')=?
          AND json_extract(authority_ceiling,'$.peerAccess.pairingId')=?
          AND json_extract(authority_ceiling,'$.peerAccess.grantId')=?`,
                [
                  inputId,
                  request.sessionId,
                  owner.tenantId,
                  binding.deviceId,
                  binding.pairingId,
                  binding.grantId
                ]
              )
            ).rows[0];
            if (!row) throw new PeerTrustError('peer_resource_denied');
          }
          const attachmentBase = `/api/v1/sessions/${request.sessionId}/attachments/`;
          if (request.path.startsWith(attachmentBase)) {
            if (!attachments) throw new PeerTrustError('peer_operation_unavailable', 501);
            try {
              return {
                status: 200,
                body: await attachments.request(
                  owner,
                  binding,
                  request.path.slice(attachmentBase.length) as PeerSessionAttachmentOperation,
                  request.body
                )
              };
            } catch (error) {
              const denied = sessionApplicationFailureOf(error);
              if (!denied) throw error;
              return {
                status: denied.status,
                body: { error: { code: denied.code, message: denied.message } }
              };
            }
          }
          if (request.method === 'POST' && request.path === '/api/v1/session-inputs') {
            const ids =
              (request.body as { attachmentVersionIds?: string[] })?.attachmentVersionIds ?? [];
            if (ids.length) {
              if (!attachments) throw new PeerTrustError('peer_operation_unavailable', 501);
              await attachments.permits(owner, binding, ids);
            }
          }
          if (request.path.startsWith('/api/v1/genui/runs/')) {
            const runId = request.path.split('/')[5]!;
            const run = await deps.runs?.store.getRun(runId);
            if (
              !run ||
              run.tenantId !== owner.tenantId ||
              run.sessionId !== request.sessionId ||
              run.input.principal?.subject.id !== owner.userId
            )
              throw new PeerTrustError('peer_resource_denied');
          }
          const body = request.body as { submissionToken?: string } | undefined;
          const token = request.path.startsWith('/api/v1/session-submissions/')
            ? request.path.split('/').at(-1)
            : body?.submissionToken;
          if (token && !(await drafts.permitsDraft(owner.tenantId, owner.userId, token, binding)))
            throw new PeerTrustError('peer_resource_denied');
          if (
            request.method === 'POST' &&
            request.path === '/api/v1/session-inputs' &&
            routes.nativeSources &&
            (await routes.nativeSources.sources(owner, 'session', [request.sessionId]))[
              request.sessionId
            ]
          )
            throw new PeerTrustError('peer_resource_denied');
          const query = { ...request.query };
          if (request.method === 'GET' && !request.path.includes('session-submissions'))
            query.limit = String(Math.min(200, Math.max(1, Number(query.limit) || 100)));
          const authority = await deps.authority(owner.ownerId);
          if (!authority.ok) throw new PeerTrustError('peer_not_authorized');
          const response = await current.run(
            { actor: owner, binding, authority, ...(resourceAudience ? { resourceAudience } : {}) },
            async () =>
              await app.inject({
                method: request.method,
                ...(request.method === 'POST' && request.path === '/api/v1/session-inputs'
                  ? { headers: { prefer: 'respond-async' } }
                  : {}),
                url:
                  request.path +
                  (Object.keys(query).length ? '?' + new URLSearchParams(query).toString() : ''),
                ...(request.method === 'POST' ? { payload: request.body ?? {} } : {})
              })
          );
          const result = response.json();
          if (
            request.method === 'GET' &&
            request.path === `/api/v1/sessions/${request.sessionId}` &&
            Array.isArray(result.inputs)
          ) {
            if (includeActivity && routes.application) {
              const activity = await routes.application.withPermissions(
                owner,
                ['sessions.read'],
                () => peerSessionActivities(routes, deps.events, owner, [request.sessionId])
              );
              result.peerActivity = activity[request.sessionId]?.liveRun;
            }
            const ownInputs = new Set(
              (
                await deps.db.query(
                  accountAccess
                    ? `SELECT id FROM session_inputs WHERE session_id=? AND tenant_id=?
                       AND actor_type='human' AND actor_id=?`
                    : `SELECT id FROM session_inputs WHERE session_id=? AND tenant_id=?
                       AND json_extract(authority_ceiling,'$.peerAccess.deviceId')=?
                       AND json_extract(authority_ceiling,'$.peerAccess.pairingId')=?
                       AND json_extract(authority_ceiling,'$.peerAccess.grantId')=?`,
                  accountAccess
                    ? [request.sessionId, owner.tenantId, owner.userId]
                    : [
                        request.sessionId,
                        owner.tenantId,
                        binding.deviceId,
                        binding.pairingId,
                        binding.grantId
                      ]
                )
              ).rows.map((row) => String(row.id))
            );
            result.inputs = result.inputs.map((input: { id: string }) => ({
              ...input,
              remoteWithdrawAllowed: ownInputs.has(input.id)
            }));
          }
          if (request.path === '/api/v1/session-drafts' && response.statusCode === 201)
            await drafts.bindDraft(owner.tenantId, owner.userId, result.submissionToken, binding);
          return { status: response.statusCode, body: result };
        });
      }
    },
    deps.clouds
  );
  const detach = deps.peer.attachSessions(peer);
  return async () => {
    detach();
    await attachments?.close();
    await app.close();
  };
}

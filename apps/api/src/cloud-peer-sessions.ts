import { peerSessionActivities, peerSessionOverview } from './peer-session-overview.js';
import { peerSessionComposer, type PeerSessionCatalog } from './peer-session-composer.js';
import { createPeerSession } from './peer-session-creation.js';
import { PeerSessionProjectFiles } from './peer-session-project-files.js';
import type { ProjectActor, ProjectFileStore } from '@keeco/plugins/sessions';
import { sessionApplicationFailureOf } from './session-application-policy.js';
import { peerSessionActions } from './peer-session-permissions.js';
import {
  registerSessionSurfaceRoutes,
  type SessionSurfaceRouteOptions
} from './session-surfaces.js';
import { registerSessionQuestionRoutes } from './session-members.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  fragmentPeerSessionRead,
  PeerSessionCreateInputSchema,
  PeerSessionRequestSchema,
  peerSessionActivity,
  PeerSessionScopeSchema,
  type SessionMemberRole
} from '@keeco/contracts';
import { peerSessionOperation } from '@keeco/connections';
import { effectiveRole, roleAllows, withSessionCommitPolicy } from '@keeco/session';
import { postgresTransactionEngine, type StorageEngine } from '@keeco/storage';
import {
  CloudPeerSessionAuthorization,
  PeerTrustError,
  readResourceIdentity,
  type AccountAuthentication,
  type DeviceResourceAuthentication,
  type ResourceAuthentication,
  type DeviceAuthorizationPort,
  type CloudPeerSessionBinding
} from '@keeco/identity';
import { registerSessionRoutes, type SessionRouteOptions } from './sessions.js';
import { registerSessionEventRoutes, type SessionEventRouteOptions } from './session-events.js';
import { registerRunRoutes, type RunRoutesOptions } from './runs.js';

export const CLOUD_PEER_SESSION_PATHS = [
  '/api/v1/device-resources/sessions',
  '/api/v1/device-resources/session-request',
  '/api/v1/device-resources/sessions-create'
] as const;

/** Finite cloud transport over the existing device-resource authentication.
 * All business operations invoke the same Session/Event/Run route owners. */
export async function registerCloudPeerSessions(
  app: FastifyInstance,
  deps: {
    pool: Pool;
    resourceCoordinator: StorageEngine;
    devices: DeviceAuthorizationPort;
    sessions: SessionRouteOptions;
    catalog?: PeerSessionCatalog;
    events: SessionEventRouteOptions;
    resources: SessionSurfaceRouteOptions['resources'];
    withProjectFiles<T>(
      proof: DeviceResourceAuthentication,
      actor: ProjectActor,
      read: (files: Pick<ProjectFileStore, 'readBytes' | 'observeNode'>) => Promise<T>
    ): Promise<T>;
    withResourceRead<T>(
      proof: DeviceResourceAuthentication,
      actor: { tenantId: string; userId: string },
      resourceId: string,
      read: () => Promise<T>
    ): Promise<T>;
    applicationForPrincipal: (
      proof?: ResourceAuthentication
    ) => import('./session-application-policy.js').SessionApplicationGuard;
    withProjectRead?: <T>(
      proof: DeviceResourceAuthentication,
      actor: { tenantId: string; userId: string },
      read: () => Promise<T>,
      commitsWrite?: boolean
    ) => Promise<T>;
    runs: RunRoutesOptions;
    account(request: FastifyRequest): Promise<AccountAuthentication | null>;
  }
) {
  const grants = new CloudPeerSessionAuthorization(deps.resourceCoordinator);
  type Invocation = {
    actor: { tenantId: string; userId: string };
    application?: ReturnType<typeof deps.applicationForPrincipal>;
    binding?: CloudPeerSessionBinding;
    resourceAudience?: 'members' | 'editors';
    proof: DeviceResourceAuthentication;
  };
  const current = new AsyncLocalStorage<Invocation>();
  const owner = Fastify({ logger: false, bodyLimit: 32768 });
  registerSessionRoutes(owner, {
    ...deps.sessions,
    applicationForRequest: () =>
      current.getStore()?.application ?? deps.applicationForPrincipal(current.getStore()?.proof),
    resolveActor: () => current.getStore()?.actor ?? null,
    requestEvidence: () => ({
      ...(current.getStore()?.binding ? { peerAccess: current.getStore()!.binding! } : {}),
      accountAuthentication: current.getStore()!.proof
    })
  });
  registerSessionSurfaceRoutes(owner, {
    resources: deps.resources,
    workspaceId: deps.sessions.workspaceId,
    resolveActor: () => current.getStore()?.actor ?? null,
    peerResourceRead: {
      audience: () => current.getStore()?.resourceAudience,
      projectFiles: new PeerSessionProjectFiles({
        store: deps.events.store,
        ...(deps.events.hydrateItems ? { hydrateItems: deps.events.hydrateItems } : {}),
        projectId: async (actor, sessionId) =>
          (await deps.sessions.projects?.sessionProjectSummaries(actor, [sessionId]))?.[sessionId]
            ?.id ?? null,
        withProjectFiles: (actor, read) => {
          const proof = current.getStore()?.proof;
          if (!proof) throw new PeerTrustError('peer_not_authorized');
          return deps.withProjectFiles(proof, actor, read);
        }
      })
    }
  });
  registerSessionEventRoutes(owner, {
    ...deps.events,
    applicationForRequest: () => deps.applicationForPrincipal(current.getStore()?.proof),
    resolveActor: () => current.getStore()?.actor ?? null
  });
  registerRunRoutes(owner, {
    ...deps.runs,
    bindInteractions: !(deps.runs.genui || deps.runs.interactionOwner),
    principalOf: () => {
      const actor = current.getStore()?.actor;
      return actor
        ? {
            tenantId: actor.tenantId,
            workspaceId: deps.sessions.workspaceId,
            subject: { kind: 'user', id: actor.userId },
            source: 'peer-device',
            ...(current.getStore()?.binding ? { peerAccess: current.getStore()!.binding! } : {}),
            accountAuthentication: current.getStore()!.proof,
            delegatedBy: null
          }
        : null;
    }
  });
  if (deps.runs.genui)
    registerSessionQuestionRoutes(owner, {
      genui: deps.runs.genui,
      workspaceId: deps.sessions.workspaceId,
      resolveActor: () => current.getStore()?.actor ?? null
    });
  await owner.ready();
  app.addHook('onClose', async () => {
    await owner.close();
  });

  const actorOf = async (
    proof: ResourceAuthentication,
    sessionId: string,
    actions: z.infer<typeof PeerSessionScopeSchema>['actions']
  ) => {
    if (actions.includes('attachment.submit'))
      throw new PeerTrustError('peer_operation_unavailable', 501);
    const identity = await readResourceIdentity(deps.pool, { account: proof });
    if (!identity) throw new PeerTrustError('peer_not_authorized');
    const row = (
      await deps.pool.query<{ tenant_id: string }>('SELECT tenant_id FROM sessions WHERE id=$1', [
        sessionId
      ])
    ).rows[0];
    const member = identity.members.find((member) => member.tenant_id === row?.tenant_id);
    if (!member) throw new PeerTrustError('peer_resource_denied');
    const actor = { tenantId: member.tenant_id, userId: member.id };
    const session = await deps.sessions.store.getSession(actor, sessionId);
    const role = effectiveRole(
      await deps.sessions.store.listMemberships(actor, sessionId),
      'human',
      actor.userId
    );
    if (!session || session.lifecycle === 'tombstoned' || !role)
      throw new PeerTrustError('peer_resource_denied');
    const native = roleAllows(role, 'input.submit')
      ? (await deps.sessions.nativeSources?.sources(actor, 'session', [sessionId]))?.[sessionId]
      : undefined;
    const available = peerSessionActions(role, Boolean(native), false);
    if (actions.some((action) => !available.includes(action)))
      throw new PeerTrustError('peer_resource_denied');
    return { actor, actions: available };
  };
  const authenticate = async (request: FastifyRequest): Promise<DeviceResourceAuthentication> => {
    const key = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1];
    const principal = key ? await deps.devices.resolveDevicePrincipal({ deviceKey: key }) : null;
    if (!principal) throw new PeerTrustError('peer_not_authorized', 401);
    return {
      kind: 'device-resource',
      accountId: principal.accountId,
      deviceId: principal.deviceId,
      generation: principal.generation
    };
  };
  const invoke = async (
    proof: DeviceResourceAuthentication,
    request: z.infer<typeof PeerSessionRequestSchema>,
    includeActivity = false
  ) => {
    const operation = peerSessionOperation(request);
    if (
      operation === 'attachment.submit' ||
      ((request.body as { attachmentVersionIds?: unknown[] })?.attachmentVersionIds?.length ?? 0) >
        0
    )
      throw new PeerTrustError('peer_operation_unavailable', 501);
    const { grant, binding } = await grants.authorize(proof, request, operation);
    const { actor } = await actorOf(proof, request.sessionId, [operation]);
    if (request.path.startsWith('/api/v1/genui/runs/')) {
      const run = await deps.runs.store.getRun(request.path.split('/')[5]!);
      if (
        !run ||
        run.tenantId !== actor.tenantId ||
        run.sessionId !== request.sessionId ||
        run.input.principal?.subject.id !== actor.userId
      )
        throw new PeerTrustError('peer_resource_denied');
    }
    const token = request.path.startsWith('/api/v1/session-submissions/')
      ? request.path.split('/').at(-1)
      : (request.body as { submissionToken?: string } | undefined)?.submissionToken;
    if (token) {
      const draft = await deps.pool.query(
        `SELECT 1 FROM session_drafts WHERE tenant_id=$1 AND actor_id=$2
        AND submission_token=$3 AND peer_binding=$4::jsonb`,
        [actor.tenantId, actor.userId, token, JSON.stringify(binding)]
      );
      if (!draft.rowCount) throw new PeerTrustError('peer_resource_denied');
    }
    if (
      grant &&
      request.path === `/api/v1/sessions/${request.sessionId}/controls` &&
      (request.body as { action?: string })?.action === 'cancel_queued'
    ) {
      const own = await deps.pool.query(
        `SELECT 1 FROM session_inputs WHERE id=$1 AND session_id=$2 AND tenant_id=$3
        AND authority_ceiling->'peerAccess'->>'deviceId'=$4 AND authority_ceiling->'peerAccess'->>'pairingId'=$5
        AND authority_ceiling->'peerAccess'->>'grantId'=$6`,
        [
          (request.body as { inputId: string }).inputId,
          request.sessionId,
          actor.tenantId,
          binding.deviceId,
          binding.pairingId,
          binding.grantId
        ]
      );
      if (!own.rowCount) throw new PeerTrustError('peer_resource_denied');
    }
    const query = { ...request.query };
    if (request.method === 'GET' && !request.path.includes('session-submissions'))
      query.limit = String(Math.min(200, Math.max(1, Number(query.limit) || 100)));
    const submitsInput = request.method === 'POST' && request.path === '/api/v1/session-inputs';
    const invoke = () =>
      current.run(
        {
          actor,
          binding,
          proof,
          ...(grant
            ? {
                resourceAudience: grant.session?.actions.includes('input.submit')
                  ? ('editors' as const)
                  : ('members' as const)
              }
            : {})
        },
        async () => {
          const response = await owner.inject({
            method: request.method,
            ...(submitsInput ? { headers: { prefer: 'respond-async' } } : {}),
            url:
              request.path +
              (Object.keys(query).length ? '?' + new URLSearchParams(query).toString() : ''),
            ...(request.method === 'POST' ? { payload: request.body ?? {} } : {})
          });
          if (request.path === '/api/v1/session-drafts' && response.statusCode === 201) {
            const bound = await deps.pool.query(
              `UPDATE session_drafts SET peer_binding=$4 WHERE tenant_id=$1 AND actor_id=$2
               AND submission_token=$3 AND peer_binding IS NULL AND consumed_at IS NULL`,
              [
                actor.tenantId,
                actor.userId,
                response.json().submissionToken,
                JSON.stringify(binding)
              ]
            );
            if (bound.rowCount !== 1) throw new PeerTrustError('peer_resource_denied');
          }
          return response;
        }
      );
    const dispatch = async () => {
      if (!submitsInput) return grants.guard(binding, operation, invoke, actor);
      // Model and command preparation can outlast a database transaction. Fence each Session
      // commit on its own connection so a revoked pairing cannot admit a prepared input.
      await grants.guard(binding, 'input.submit', async () => undefined, actor);
      return withSessionCommitPolicy(
        deps.pool,
        (client) =>
          postgresTransactionEngine(client).transact((tx) => grants.guardInputCommit(tx, binding)),
        invoke
      );
    };
    // Resolve application installations before the device grant starts holding credential rows.
    const scopeRead =
      request.method === 'GET' &&
      request.path.startsWith('/api/v1/sessions/' + request.sessionId + '/resource-');
    const resourceId = request.query.resourceId;
    const response = scopeRead
      ? await deps
          .applicationForPrincipal(proof)
          .withPermissions(actor, ['sessions.read'], () =>
            resourceId ? deps.withResourceRead(proof, actor, resourceId, dispatch) : dispatch()
          )
      : await dispatch();
    const body = response.json();
    if (request.path === `/api/v1/sessions/${request.sessionId}` && response.statusCode === 200) {
      if (includeActivity) {
        const activity = await deps
          .applicationForPrincipal(proof)
          .withPermissions(actor, ['sessions.read'], () =>
            peerSessionActivities(deps.sessions, deps.events, actor, [request.sessionId])
          );
        body.peerActivity = activity[request.sessionId]?.liveRun;
      }
      if (Array.isArray(body.inputs)) {
        const ownInputs = new Set(
          (
            await deps.pool.query<{ id: string }>(
              grant
                ? `SELECT id FROM session_inputs WHERE session_id=$1 AND tenant_id=$2
                   AND authority_ceiling->'peerAccess'->>'deviceId'=$3
                   AND authority_ceiling->'peerAccess'->>'pairingId'=$4
                   AND authority_ceiling->'peerAccess'->>'grantId'=$5`
                : `SELECT id FROM session_inputs WHERE session_id=$1 AND tenant_id=$2
                   AND actor_type='human' AND actor_id=$3`,
              grant
                ? [
                    request.sessionId,
                    actor.tenantId,
                    binding.deviceId,
                    binding.pairingId,
                    binding.grantId
                  ]
                : [request.sessionId, actor.tenantId, actor.userId]
            )
          ).rows.map((row) => row.id)
        );
        body.inputs = body.inputs.map((item: { id: string }) => ({
          ...item,
          remoteWithdrawAllowed: ownInputs.has(item.id)
        }));
      }
    }
    // Recheck the live user and device before disclosing the completed projection.
    try {
      const live = await actorOf(proof, request.sessionId, [operation]);
      if (live.actor.userId !== actor.userId || live.actor.tenantId !== actor.tenantId)
        throw new PeerTrustError('peer_resource_denied');
      if (request.path === `/api/v1/sessions/${request.sessionId}` && response.statusCode === 200) {
        if (grant)
          body.role =
            grant.session!.actions.includes('input.submit') &&
            ['owner', 'editor'].includes(body.role)
              ? 'editor'
              : 'viewer';
        body.session = {
          ...body.session,
          remoteAccess: {
            deviceId: request.targetDeviceId,
            viewerDeviceId: proof.deviceId,
            actions: grant?.session?.actions ?? live.actions
          }
        };
      }
      await grants.authorize(proof, request, operation);
    } catch (error) {
      if (request.method === 'POST')
        throw new PeerTrustError('peer_authorization_changed_after_dispatch', 503);
      throw error;
    }
    if (request.readFragment)
      return fragmentPeerSessionRead(request.readFragment, { status: response.statusCode, body });
    if (Buffer.byteLength(JSON.stringify({ status: response.statusCode, body })) > 192 * 1024)
      throw new PeerTrustError('peer_response_too_large', 413);
    return { status: response.statusCode, body };
  };
  const guarded =
    (handler: (request: FastifyRequest) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: import('fastify').FastifyReply) => {
      reply.header('cache-control', 'no-store');
      try {
        return await handler(request);
      } catch (error) {
        const application = sessionApplicationFailureOf(error);
        if (application)
          return reply
            .code(application.status)
            .send({ error: { code: application.code, message: application.message } });
        const failure =
          error instanceof PeerTrustError
            ? error
            : new PeerTrustError('peer_service_unavailable', 503);
        return reply
          .code(failure.statusCode)
          .send({ error: { code: failure.code, message: '会话访问不可用' } });
      }
    };
  const accountDirectory = async (
    proof: DeviceResourceAuthentication,
    deviceId: string,
    cursor: string | undefined,
    includeContext = false,
    includeCreate = false,
    includeMetadata = false,
    includeComposer = false
  ) => {
    const pairingId = await grants.connected(proof, deviceId);
    const readSubjects = async () => {
      const identity = await readResourceIdentity(deps.pool, { account: proof });
      if (!identity) throw new PeerTrustError('peer_not_authorized');
      const application = deps.applicationForPrincipal(proof);
      const members = identity.members.map((member) => ({
        tenantId: member.tenant_id,
        userId: member.id
      }));
      const permitted = await Promise.all(
        members.map(async (subject) => {
          try {
            return await application.withPermissions(
              subject,
              ['sessions.read'],
              async () => subject
            );
          } catch (error) {
            if (sessionApplicationFailureOf(error)?.status === 403) return null;
            throw error;
          }
        })
      );
      return permitted.filter((subject) => subject !== null);
    };
    const subjects = await readSubjects();
    const page = subjects[0]
      ? await deps.sessions.store.listSessions(
          { tenantId: subjects[0].tenantId, workspaceId: deps.sessions.workspaceId },
          subjects[0].userId,
          { subjects, historyOnly: true, limit: 64, ...(cursor ? { cursor } : {}) }
        )
      : { sessions: [], nextCursor: null };
    const ids = page.sessions.map((session) => session.id);
    const native = new Set<string>();
    const overview: Awaited<ReturnType<typeof peerSessionOverview>>['sessions'] = {};
    await Promise.all(
      subjects.map(async (subject) => {
        const own = page.sessions.filter((session) => session.tenantId === subject.tenantId);
        if (!own.length) return;
        const sources = await deps.sessions.nativeSources?.sources(
          subject,
          'session',
          own.map((session) => session.id)
        );
        for (const id of Object.keys(sources ?? {})) native.add(id);
        if (includeContext) {
          const withProjectRead = deps.withProjectRead;
          const context = await peerSessionOverview(deps.sessions, deps.events, subject, own, {
            withProjectRead: withProjectRead
              ? (read) => withProjectRead(proof, subject, read)
              : undefined,
            includeMetadata
          });
          Object.assign(overview, context.sessions);
        }
      })
    );
    const roles = ids.length
      ? (
          await deps.pool.query<{ session_id: string; role: SessionMemberRole }>(
            `SELECT m.session_id, m.role FROM session_memberships m
             JOIN jsonb_to_recordset($2::jsonb) AS subject("tenantId" text, "userId" text)
               ON subject."tenantId"=m.tenant_id AND subject."userId"=m.principal_id
             JOIN sessions s ON s.id=m.session_id AND s.tenant_id=m.tenant_id
             WHERE m.session_id=ANY($1::text[]) AND s.lifecycle<>'tombstoned'
               AND m.principal_type='human' AND m.status='active'`,
            [ids, JSON.stringify(await readSubjects())]
          )
        ).rows
      : [];
    const byId = new Map(roles.map(({ session_id, role }) => [session_id, role]));
    let canCreateSession = false;
    const readComposer = includeContext && includeComposer && !cursor;
    const ownerActor =
      includeCreate || readComposer ? await grants.sessionCreationOwner(proof) : null;
    const ownerSubject = subjects.find(
      (subject) => subject.userId === ownerActor?.userId && subject.tenantId === ownerActor.tenantId
    );
    if (includeCreate && ownerSubject) {
      try {
        canCreateSession = await deps
          .applicationForPrincipal(proof)
          .withPermissions(ownerSubject, ['sessions.create'], async () => true);
      } catch (error) {
        if (!sessionApplicationFailureOf(error)) throw error;
      }
    }
    const sessions = page.sessions.flatMap((session) => {
      const role = byId.get(session.id);
      if (!role) return [];
      return [
        {
          id: session.id,
          title: session.title,
          lifecycle: session.lifecycle,
          updatedAt: session.updatedAt.toISOString(),
          pairingId,
          grantId: pairingId,
          ...overview[session.id],
          actions: peerSessionActions(role, native.has(session.id), false)
        }
      ];
    });
    const directory = {
      deviceId,
      accountId: proof.accountId,
      sourceDeviceId: proof.deviceId,
      accountPairingId: pairingId,
      ...(includeCreate ? { canCreateSession } : {}),
      sessions,
      nextCursor: page.nextCursor
    };
    if (readComposer && ownerSubject) {
      const projectCreation =
        canCreateSession && deps.sessions.projects && deps.withProjectRead
          ? await deps.withProjectRead(proof, ownerSubject, async () => true).catch(() => false)
          : false;
      const composer = await peerSessionComposer(
        directory,
        deps.applicationForPrincipal(proof),
        { ...ownerSubject, accountAuthentication: proof },
        deps.catalog,
        { attachments: false, projectCreation }
      );
      Object.assign(directory, composer);
    }
    if ((await grants.connected(proof, deviceId)) !== pairingId)
      throw new PeerTrustError('peer_not_authorized');
    return directory;
  };
  app.post(
    CLOUD_PEER_SESSION_PATHS[2],
    { bodyLimit: 2048 },
    guarded(async (request) => {
      const parsed = PeerSessionCreateInputSchema.extend({
        accountId: z.uuidv7(),
        sourceDeviceId: z.uuidv7()
      }).safeParse(request.body);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      const proof = await authenticate(request);
      const { accountId, sourceDeviceId, deviceId, pairingId } = parsed.data;
      if (accountId !== proof.accountId || sourceDeviceId !== proof.deviceId)
        throw new PeerTrustError('peer_resource_denied');
      const access = deps.withProjectRead;
      const application = deps.applicationForPrincipal(proof);
      return grants.withSessionCreation(proof, deviceId, pairingId, (actor) =>
        application.withPermissions(actor, ['sessions.read'], () =>
          current.run({ actor, proof, application }, () =>
            createPeerSession(
              owner,
              deps.sessions,
              actor,
              parsed.data,
              access ? (task) => access(proof, actor, task, true) : undefined
            )
          )
        )
      );
    })
  );
  app.post(
    CLOUD_PEER_SESSION_PATHS[1],
    { bodyLimit: 20000 },
    guarded(async (request) => {
      const parsed = PeerSessionRequestSchema.safeParse(request.body);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      return await invoke(await authenticate(request), parsed.data);
    })
  );
  app.post(
    CLOUD_PEER_SESSION_PATHS[0],
    { bodyLimit: 1024 },
    guarded(async (request) => {
      const parsed = z.strictObject({ targetDeviceId: z.uuidv7() }).safeParse(request.body);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      const proof = await authenticate(request);
      const query = z
        .object({
          scope: z.literal('account').optional(),
          context: z.literal('true').optional(),
          metadata: z.literal('true').optional(),
          composer: z.literal('true').optional(),
          cursor: z.string().min(1).max(256).optional()
        })
        .safeParse(request.query);
      if (!query.success) throw new PeerTrustError('peer_request_invalid', 400);
      if (query.data.scope === 'account')
        return accountDirectory(
          proof,
          parsed.data.targetDeviceId,
          query.data.cursor,
          query.data.context === 'true',
          request.headers['x-keeco-peer-session-create'] === '1',
          query.data.metadata === 'true',
          query.data.composer === 'true'
        );
      const available = await grants.visible(proof, parsed.data.targetDeviceId);
      available.sort(
        (a, b) =>
          Number(b.session!.actions.includes('input.submit')) -
          Number(a.session!.actions.includes('input.submit'))
      );
      const sessions = [],
        seen = new Set<string>();
      for (const grant of available)
        for (const sessionId of grant.session!.sessionIds) {
          if (seen.has(sessionId)) continue;
          try {
            const response = await invoke(
              proof,
              {
                version: 1,
                pairingId: grant.pairingId,
                grantId: grant.id,
                targetDeviceId: parsed.data.targetDeviceId,
                sessionId,
                method: 'GET',
                path: `/api/v1/sessions/${sessionId}`,
                query: { limit: '1', pendingOnly: 'true' }
              },
              query.data.context === 'true'
            );
            if (response.status !== 200 || !('session' in response.body)) continue;
            const detail = response.body.session;
            sessions.push({
              id: sessionId,
              title: detail.title,
              lifecycle: detail.lifecycle,
              updatedAt: detail.updatedAt,
              ...(query.data.context ? peerSessionActivity(response.body.peerActivity) : {}),
              pairingId: grant.pairingId,
              grantId: grant.id,
              actions: grant.session!.actions
            });
            seen.add(sessionId);
          } catch (error) {
            // Other sessions remain discoverable when this owner is unavailable.
            void error;
          }
        }
      const page = await accountDirectory(proof, parsed.data.targetDeviceId, undefined);
      return {
        deviceId: parsed.data.targetDeviceId,
        accountId: proof.accountId,
        sourceDeviceId: proof.deviceId,
        // Older clients use the original envelope and can still resolve saved grant links.
        sessions: [...sessions, ...page.sessions.filter((session) => !seen.has(session.id))]
      };
    })
  );
  const account = async (request: FastifyRequest): Promise<AccountAuthentication> => {
    const proof = await deps.account(request);
    if (!proof || request.headers.origin !== `${request.protocol}://${request.host}`)
      throw new PeerTrustError('peer_local_auth_required', 401);
    return proof;
  };
  app.post(
    '/api/v1/account/device-access/session-grant',
    { bodyLimit: 20000 },
    guarded(async (request) => {
      const proof = await account(request);
      const parsed = z
        .strictObject({
          deviceId: z.uuidv7(),
          session: PeerSessionScopeSchema,
          purpose: z.string().min(1).max(120),
          ttlSeconds: z.number().int().min(60).max(86400)
        })
        .safeParse(request.body);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      return grants.approve(proof, parsed.data, async (ids, actions) => {
        for (const id of ids) await actorOf(proof, id, actions);
      });
    })
  );
  app.post(
    '/api/v1/account/device-access/session-grants',
    { bodyLimit: 1024 },
    guarded(async (request) => {
      const parsed = z.strictObject({ deviceId: z.uuidv7() }).safeParse(request.body);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      return { grants: await grants.owned(await account(request), parsed.data.deviceId) };
    })
  );
  app.post(
    '/api/v1/account/device-access/revoke-session-grant',
    { bodyLimit: 1024 },
    guarded(async (request) => {
      const parsed = z.strictObject({ grantId: z.uuidv7() }).safeParse(request.body);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      await grants.revoke(await account(request), parsed.data.grantId);
      return { revoked: true };
    })
  );
}

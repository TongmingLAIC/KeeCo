import { z } from 'zod';
import {
  PEER_RESOURCE_CHUNK_BYTES,
  PEER_RESOURCE_MAX_BYTES,
  PEER_SESSION_DIRECTORY_MAX_PROJECTS,
  peerSessionAttachmentPayloads,
  type PeerSessionAttachmentOperation,
  PeerCredentialSchema,
  PeerGrantViewSchema,
  PeerSessionRequestSchema,
  PeerSessionResponseSchema,
  fragmentPeerSessionRead,
  PeerSessionScopeSchema,
  peerSessionLiveRunSchema,
  peerSessionComposerSchema,
  peerSessionModelIdSchema,
  peerSessionOverviewSchema,
  peerSessionProjectSchema,
  sessionExecutionOptionsSchema,
  peerSessionActivity,
  PeerSessionDirectoryInputSchema,
  PeerSessionCreateInputSchema,
  PeerSessionCreateResultSchema,
  type PeerSessionDirectoryGroup
} from '@keeco/contracts';
import {
  PeerTrustError,
  type PeerCertificate,
  type PeerGrant,
  type PeerPair
} from '@keeco/identity/portable';
import type { PeerConnectionsCore, PeerSessionPort } from './peer-connections-core.js';
import type { ConnectedPeerSessions } from './connected-peer-sessions.js';
import {
  directoryFailure,
  mapDirectoryDevices,
  mergeDirectoryGroups
} from './session-directory.js';

export type PeerSessionRequest = z.infer<typeof PeerSessionRequestSchema>;
export type PeerSessionBinding = {
  pairingId: string;
  grantId: string;
  revision: number;
  deviceId: string;
  sessionId: string;
};
type SessionOperation = NonNullable<PeerGrant['session']>['actions'][number];
type PeerSessionSummary = Omit<
  PeerSessionDirectoryGroup['sessions'][number],
  'pairingId' | 'grantId'
>;
const ownerDirectorySchema = z
  .strictObject({
    composer: peerSessionComposerSchema.optional(),
    projects: z.array(peerSessionProjectSchema).max(PEER_SESSION_DIRECTORY_MAX_PROJECTS).optional(),
    sessions: z
      .array(
        peerSessionOverviewSchema.safeExtend({
          actions: PeerSessionScopeSchema.shape.actions
        })
      )
      .max(64),
    nextCursor: z.string().min(1).max(256).nullable(),
    canCreateSession: z.boolean().optional()
  })
  .nullable();
export interface PeerSessionOwner {
  attachmentsAvailable?: boolean;
  account?: {
    create?(pair: PeerPair, commandKey: string, projectId?: string): Promise<{ sessionId: string }>;
    actions(sessionId: string): Promise<SessionOperation[]>;
    list(
      cursor?: string,
      includeContext?: boolean,
      includeCreate?: boolean,
      includeMetadata?: boolean,
      includeComposer?: boolean
    ): Promise<{
      sessions: PeerSessionSummary[];
      projects?: PeerSessionDirectoryGroup['projects'];
      composer?: PeerSessionDirectoryGroup['composer'];
      nextCursor: string | null;
      canCreateSession?: boolean;
    }>;
  };
  validate(
    sessionIds: string[],
    actions?: NonNullable<PeerGrant['session']>['actions']
  ): Promise<void>;
  request(
    request: PeerSessionRequest,
    binding: PeerSessionBinding,
    includeActivity?: boolean,
    resourceAudience?: 'members' | 'editors'
  ): Promise<{ status: number; body: unknown }>;
}

/** An explicit operation allowlist; this is never an arbitrary HTTP tunnel. */
export function peerSessionOperation(
  request: PeerSessionRequest
): NonNullable<PeerGrant['session']>['actions'][number] {
  const base = `/api/v1/sessions/${request.sessionId}`;
  const { method, path, query, body } = request;
  if (method === 'GET' && path.startsWith(base + '/resource-')) {
    const reference = {
      resourceId: z.string().min(1).max(200),
      versionRef: z.string().min(1).max(200)
    };
    const valid =
      (path === base + '/resource-links' &&
        z
          .strictObject({ relation: z.literal('artifact_delivery'), activeOnly: z.literal('true') })
          .safeParse(query).success) ||
      (path === base + '/resource-description' &&
        z.strictObject(reference).safeParse(query).success) ||
      (path === base + '/resource-content' &&
        z
          .strictObject({
            ...reference,
            offset: z
              .string()
              .regex(/^(0|[1-9][0-9]{0,7})$/)
              .refine(
                (v) =>
                  Number(v) < PEER_RESOURCE_MAX_BYTES && Number(v) % PEER_RESOURCE_CHUNK_BYTES === 0
              )
          })
          .safeParse(query).success);
    if (!valid || body !== undefined) throw new PeerTrustError('peer_request_invalid', 400);
    return 'read';
  }
  if (
    query.conversation !== undefined &&
    (method !== 'GET' || path !== `${base}/items` || query.conversation !== '1')
  )
    throw new PeerTrustError('peer_request_invalid', 400);
  if (
    Object.keys(query).some(
      (key) =>
        ![
          'cursor',
          'limit',
          'after',
          'before',
          'afterInputSeq',
          'pendingOnly',
          'conversation',
          'from',
          'previewSeq'
        ].includes(key)
    )
  )
    throw new PeerTrustError('peer_request_invalid', 400);
  if (method === 'POST' && path.startsWith(`${base}/attachments/`)) {
    const operation = path.slice(`${base}/attachments/`.length) as PeerSessionAttachmentOperation;
    if (
      !Object.hasOwn(peerSessionAttachmentPayloads, operation) ||
      !peerSessionAttachmentPayloads[operation].safeParse(body).success ||
      Object.keys(query).length
    )
      throw new PeerTrustError('peer_request_invalid', 400);
    return operation === 'read' || operation === 'detail' ? 'read' : 'attachment.submit';
  }
  if (
    method === 'GET' &&
    [
      base,
      `${base}/items`,
      `${base}/events`,
      `${base}/fork-origin`,
      `${base}/context-statistics`
    ].includes(path)
  )
    return 'read';
  if (method === 'GET' && /^\/api\/v1\/session-submissions\/[A-Za-z0-9_-]{8,200}$/.test(path))
    return 'input.submit';
  if (method === 'POST' && path === '/api/v1/session-drafts') {
    // The shared composer scopes its submission credential to the conversation
    // it is continuing. Keep that target bound to the authorized peer session.
    if (
      !z.strictObject({ sessionId: z.literal(request.sessionId).optional() }).safeParse(body ?? {})
        .success
    )
      throw new PeerTrustError('peer_request_invalid', 400);
    return 'input.submit';
  }
  if (method === 'POST' && path === '/api/v1/session-inputs') {
    const input = z
      .strictObject({
        submissionToken: z.string().min(8).max(200),
        sessionId: z.literal(request.sessionId),
        kind: z.enum(['advance', 'queue', 'steer', 'context']),
        text: z.string().trim().min(1).max(16000),
        modelId: peerSessionModelIdSchema.optional(),
        executionOptions: sessionExecutionOptionsSchema.pick({ taskMode: true }).optional(),
        expectedControlRevision: z.number().int().nonnegative().optional(),
        targetRunId: z.uuidv7().optional(),
        attachmentVersionIds: z.array(z.uuidv7()).max(64).optional()
      })
      .safeParse(body);
    if (
      !input.success ||
      ((request.grantId !== request.pairingId || input.data.kind === 'steer') &&
        (input.data.modelId !== undefined || input.data.executionOptions !== undefined))
    )
      throw new PeerTrustError('peer_request_invalid', 400);
    return 'input.submit';
  }
  const questions = `/api/v1/genui/sessions/${request.sessionId}/questions`;
  if (method === 'POST' && path === `${questions}/answers`) {
    if (
      !z
        .strictObject({
          answers: z
            .array(
              z.strictObject({
                questionId: z.string().min(1).max(300),
                answer: z.string().trim().min(1).max(20000)
              })
            )
            .min(1)
            .max(50)
        })
        .safeParse(body).success
    )
      throw new PeerTrustError('peer_request_invalid', 400);
    return 'input.submit';
  }
  if (method === 'POST' && path.startsWith(`${questions}/`) && path.endsWith('/answers')) {
    const id = path.slice(questions.length + 1, -'/answers'.length);
    if (
      !id ||
      id.length > 900 ||
      id.includes('/') ||
      !z.strictObject({ answer: z.unknown(), followUp: z.boolean().optional() }).safeParse(body)
        .success
    )
      throw new PeerTrustError('peer_request_invalid', 400);
    return 'input.submit';
  }
  if (method === 'POST' && path === `${base}/controls`) {
    const control = z
      .strictObject({
        controlToken: z.string().min(8).max(200),
        action: z.enum(['stop', 'continue', 'cancel_queued']),
        inputId: z.uuidv7().optional(),
        expectedControlRevision: z.number().int().nonnegative().optional(),
        scope: z.enum(['session', 'run']).optional()
      })
      .safeParse(body);
    if (!control.success || (control.data.action === 'cancel_queued' && !control.data.inputId))
      throw new PeerTrustError('peer_request_invalid', 400);
    return control.data.action === 'cancel_queued' ? 'input.submit' : 'control.stop';
  }
  // Tool call IDs come from the execution protocol (for example call_abc),
  // not from KeeCo's entity ID allocator. Keep them one bounded path segment.
  if (
    method === 'POST' &&
    /^\/api\/v1\/genui\/runs\/[a-f0-9-]{36}\/permissions\/[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,199}$/.test(
      path
    )
  ) {
    if (
      !z
        .strictObject({
          requestDigest: z.string().min(1).max(200),
          decision: z.enum(['approved', 'rejected'])
        })
        .safeParse(body).success
    )
      throw new PeerTrustError('peer_request_invalid', 400);
    return 'approval.respond';
  }
  throw new PeerTrustError('peer_resource_denied');
}

function sessionPeerPath(request: PeerSessionRequest) {
  const base = '/api/v1/sessions/' + request.sessionId;
  if (request.method === 'GET' && request.path === base + '/resource-content')
    return '/v1/sessions/resources';
  return request.path.startsWith(base + '/attachments/')
    ? '/v1/sessions/attachments'
    : '/v1/sessions/request';
}

/** Connection adapter over the original Session owner; no conversation or execution state. */
export class PeerSessions implements PeerSessionPort {
  get attachmentsAvailable() {
    return this.owner?.attachmentsAvailable === true;
  }
  get ownerAccessAvailable() {
    return Boolean(this.owner?.account);
  }

  async readOwnerAccess(pair: PeerPair, signal: AbortSignal) {
    return (await this.readOwnerDirectory(pair, undefined, signal)) !== null;
  }

  private async readOwnerDirectory(
    pair: PeerPair,
    cursor?: string,
    signal?: AbortSignal,
    includeContext = false
  ) {
    const read = (path: string, options: Record<string, boolean> = {}) =>
      this.peer.call(
        pair,
        path,
        {
          version: 1,
          pairingId: pair.id,
          ...(cursor ? { cursor } : {}),
          ...options
        },
        undefined,
        false,
        signal
      );
    try {
      if (includeContext) {
        try {
          // Older owners strictly reject unknown fields. Keep creation access when supported.
          const metadata = { includeCreate: true, includeMetadata: true };
          const versions = [
            ...(!cursor ? [{ ...metadata, includeComposer: true }] : []),
            metadata,
            { includeCreate: true }
          ];
          for (const options of versions) {
            try {
              return ownerDirectorySchema.parse(await read('/v1/sessions/owner/overview', options));
            } catch (error) {
              if (
                'includeComposer' in options &&
                (error instanceof z.ZodError ||
                  (error instanceof PeerTrustError && error.code === 'peer_response_too_large'))
              )
                continue;
              if (
                !(error instanceof PeerTrustError) ||
                !['peer_request_invalid', 'peer_service_unavailable'].includes(error.code)
              )
                throw error;
            }
          }
          return ownerDirectorySchema.parse(await read('/v1/sessions/owner/overview'));
        } catch (error) {
          if (
            !(error instanceof z.ZodError) &&
            !(
              error instanceof PeerTrustError &&
              [
                'peer_operation_unavailable',
                'peer_request_invalid',
                'peer_use_credential_required',
                'peer_version_unsupported',
                'peer_response_too_large',
                'peer_response_invalid',
                'peer_service_unavailable',
                'peer_transport_unavailable',
                'peer_result_unknown'
              ].includes(error.code)
            )
          )
            throw error;
        }
      }
      return ownerDirectorySchema.parse(await read('/v1/sessions/owner/directory'));
    } catch (error) {
      if (
        error instanceof PeerTrustError &&
        ['peer_operation_unavailable', 'peer_use_credential_required'].includes(error.code)
      )
        return null;
      throw error;
    }
  }

  private readonly credentials = new Map<string, Promise<z.infer<typeof PeerCredentialSchema>>>();
  private readonly credentialDeadlines = new Map<string, number>();
  private async credential(pair: PeerPair, grantId: string) {
    const key = `${pair.id}:${grantId}`;
    const cached = this.credentials.get(key);
    if (cached) {
      const value = await cached;
      if (
        (this.credentialDeadlines.get(key) ?? 0) >
        Date.parse(await this.peer.trust.time()) + 10000
      )
        return value;
      this.credentials.delete(key);
    }
    if (this.credentials.size >= 100) {
      this.credentials.clear();
      this.credentialDeadlines.clear();
    }
    const issuedAt = Date.parse(await this.peer.trust.time());
    const pending = this.peer
      .call(pair, '/v1/credentials', { version: 1, pairingId: pair.id, grantId })
      .then((value) => {
        const parsed = PeerCredentialSchema.parse(value);
        this.credentialDeadlines.set(key, issuedAt + (parsed.lifetimeMs ?? 0));
        return parsed;
      });
    this.credentials.set(key, pending);
    try {
      return await pending;
    } catch (error) {
      if (this.credentials.get(key) === pending) this.credentials.delete(key);
      throw error;
    }
  }
  private async requestWithCredential(
    pair: PeerPair,
    grantId: string,
    path: string,
    request: unknown
  ) {
    for (let attempt = 0; ; attempt++) {
      const credential = await this.credential(pair, grantId);
      if (credential.action !== 'session.access' || credential.resourceId !== pair.peerDeviceId)
        throw new PeerTrustError('peer_resource_denied');
      try {
        return await this.peer.call(pair, path, request, credential.token);
      } catch (error) {
        // Only transport authorization refusals prove the operation was not dispatched.
        if (
          attempt ||
          !(error instanceof PeerTrustError) ||
          !(error.code === 'peer_resource_denied' || error.code.startsWith('peer_use_credential_'))
        )
          throw error;
        this.credentials.delete(pair.id + ':' + grantId);
        this.credentialDeadlines.delete(pair.id + ':' + grantId);
      }
    }
  }
  constructor(
    private readonly peer: PeerConnectionsCore,
    private readonly owner: PeerSessionOwner | undefined,
    private readonly clouds?: ConnectedPeerSessions
  ) {}
  async validateScope(token: string, scope: NonNullable<PeerGrant['session']>) {
    await this.peer.trust.session(token);
    if (!this.owner) throw new PeerTrustError('peer_operation_unavailable', 404);
    await this.owner.validate(scope.sessionIds, scope.actions);
  }
  async remote(
    deviceId: string,
    certificate: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ) {
    const owner = this.owner;
    if (!owner) throw new PeerTrustError('peer_operation_unavailable', 404);
    if (path === '/v1/sessions/owner/create') {
      const parsed = PeerSessionCreateInputSchema.extend({ version: z.literal(1) }).safeParse(body);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      const input = parsed.data;
      if (input.deviceId !== deviceId) throw new PeerTrustError('peer_resource_denied');
      const pair = await this.peer.trust.proof(deviceId, certificate, input.pairingId);
      if (!pair.useOwnerSessions || !pair.acknowledged || pair.revocationPending)
        throw new PeerTrustError('peer_not_authorized');
      if (!owner.account?.create) throw new PeerTrustError('peer_operation_unavailable', 404);
      return owner.account.create(pair, input.commandKey, input.projectId);
    }
    if (path === '/v1/sessions/owner/directory' || path === '/v1/sessions/owner/overview') {
      const input = z
        .strictObject({
          version: z.literal(1),
          pairingId: z.uuidv7(),
          cursor: z.string().min(1).max(256).optional(),
          includeCreate: z.literal(true).optional(),
          includeMetadata: z.literal(true).optional(),
          includeComposer: z.literal(true).optional()
        })
        .parse(body);
      const pair = await this.peer.trust.proof(deviceId, certificate, input.pairingId);
      if (!owner.account || !pair.useOwnerSessions || !pair.acknowledged || pair.revocationPending)
        return null;
      const page = await owner.account.list(
        input.cursor,
        path === '/v1/sessions/owner/overview',
        input.includeCreate,
        path === '/v1/sessions/owner/overview' && input.includeMetadata,
        path === '/v1/sessions/owner/overview' && !input.cursor && input.includeComposer
      );
      const current = await this.peer.trust.proof(deviceId, certificate, input.pairingId);
      if (!current.useOwnerSessions || !current.acknowledged || current.revocationPending)
        throw new PeerTrustError('peer_not_authorized');
      return page;
    }
    if (path === '/v1/sessions/directory') {
      if (!token) throw new PeerTrustError('peer_use_credential_required', 401);
      const directory = z
        .strictObject({
          version: z.literal(1),
          pairingId: z.uuidv7(),
          grantId: z.uuidv7(),
          targetDeviceId: z.uuidv7()
        })
        .parse(body);
      if (directory.targetDeviceId !== deviceId) throw new PeerTrustError('peer_resource_denied');
      const grant = await this.peer.authorization.authorize(
        deviceId,
        certificate,
        token,
        deviceId,
        'session.access'
      );
      if (
        grant.id !== directory.grantId ||
        grant.pairingId !== directory.pairingId ||
        !grant.session?.actions.includes('read')
      )
        throw new PeerTrustError('peer_resource_denied');
      const sessions = [];
      for (const sessionId of grant.session.sessionIds) {
        try {
          await owner.validate([sessionId], ['read']);
          const response = await owner.request(
            {
              ...directory,
              sessionId,
              method: 'GET',
              path: `/api/v1/sessions/${sessionId}`,
              query: { limit: '1', pendingOnly: 'true' }
            },
            {
              pairingId: grant.pairingId,
              grantId: grant.id,
              revision: grant.revision,
              deviceId: certificate.deviceId,
              sessionId
            },
            true
          );
          const detail = response.body as {
            liveRun?: unknown;
            peerActivity?: unknown;
            session?: { id: string; title: string; lifecycle: string; updatedAt: string };
          };
          if (response.status === 200 && detail.session?.id === sessionId)
            sessions.push({
              id: sessionId,
              title: detail.session.title,
              lifecycle: detail.session.lifecycle,
              updatedAt: detail.session.updatedAt,
              ...peerSessionActivity(detail.peerActivity ?? detail.liveRun),
              grantId: grant.id,
              actions: grant.session.actions
            });
        } catch {
          /* One unavailable session does not hide its siblings. */
        }
      }
      await this.peer.authorization.authorize(
        deviceId,
        certificate,
        token,
        deviceId,
        'session.access'
      );
      return { sessions };
    }
    if (
      !['/v1/sessions/request', '/v1/sessions/attachments', '/v1/sessions/resources'].includes(path)
    )
      throw new PeerTrustError('peer_operation_unavailable', 404);
    const parsed = PeerSessionRequestSchema.safeParse(body);
    if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
    const request = parsed.data;
    if (request.targetDeviceId !== deviceId) throw new PeerTrustError('peer_resource_denied');
    const operation = peerSessionOperation(request);
    if (
      sessionPeerPath(request) !== path ||
      (path === '/v1/sessions/resources' && request.readFragment)
    )
      throw new PeerTrustError('peer_request_invalid', 400);
    if (path === '/v1/sessions/attachments' && !this.attachmentsAvailable)
      throw new PeerTrustError('peer_operation_unavailable', 501);
    const ownerAccess = request.grantId === request.pairingId;
    const hasAttachments =
      request.path === '/api/v1/session-inputs' &&
      ((request.body as { attachmentVersionIds?: string[] })?.attachmentVersionIds?.length ?? 0) >
        0;
    const required: SessionOperation[] = hasAttachments
      ? [operation, 'attachment.submit']
      : [operation];
    const check = async () => {
      if (ownerAccess) {
        const pair = await this.peer.trust.proof(deviceId, certificate, request.pairingId);
        if (
          !owner.account ||
          !pair.useOwnerSessions ||
          !pair.acknowledged ||
          pair.revocationPending
        )
          throw new PeerTrustError('peer_not_authorized');
        const actions = await owner.account.actions(request.sessionId);
        if (required.some((action) => !actions.includes(action)))
          throw new PeerTrustError('peer_resource_denied');
        return { actions, revision: 1 };
      }
      if (!token) throw new PeerTrustError('peer_use_credential_required', 401);
      const grant = await this.peer.authorization.authorize(
        deviceId,
        certificate,
        token,
        deviceId,
        'session.access'
      );
      if (
        grant.id !== request.grantId ||
        grant.pairingId !== request.pairingId ||
        !grant.session?.sessionIds.includes(request.sessionId) ||
        required.some((action) => !grant.session!.actions.includes(action))
      )
        throw new PeerTrustError('peer_resource_denied');
      return { actions: grant.session.actions, revision: grant.revision };
    };
    const { revision, actions: allowed } = await check();
    if (!ownerAccess) await owner.validate([request.sessionId], [operation]);
    if (
      !ownerAccess &&
      request.path.endsWith('/controls') &&
      (request.body as { action?: string })?.action === 'stop'
    )
      request.body = { ...(request.body as Record<string, unknown>), scope: 'run' };
    const result = await owner.request(
      request,
      {
        pairingId: request.pairingId,
        grantId: request.grantId,
        revision,
        deviceId: certificate.deviceId,
        sessionId: request.sessionId
      },
      false,
      ownerAccess ? undefined : allowed.includes('input.submit') ? 'editors' : 'members'
    );
    const detailRequested =
      request.method === 'GET' &&
      request.path === `/api/v1/sessions/${request.sessionId}` &&
      result.status === 200;
    const label = detailRequested ? (await this.peer.trust.configured())?.device.label : undefined;
    const { actions } = await check().catch((error: unknown) => {
      if (request.method === 'POST')
        throw new PeerTrustError('peer_authorization_changed_after_dispatch', 503);
      throw error;
    });
    if (detailRequested && result.body && typeof result.body === 'object') {
      const detail = result.body as { role: string; session: Record<string, unknown> };
      if (!ownerAccess)
        detail.role =
          actions.includes('input.submit') && ['owner', 'editor'].includes(detail.role)
            ? 'editor'
            : 'viewer';
      detail.session = {
        ...detail.session,
        remoteAccess: { deviceId, viewerDeviceId: certificate.deviceId, label, actions }
      };
    }
    return request.readFragment ? fragmentPeerSessionRead(request.readFragment, result) : result;
  }
  private async targetPair(token: string, pairingId: string, deviceId: string) {
    const pair = await this.peer.trust.owned(token, pairingId).catch((error: unknown) => {
      if (error instanceof PeerTrustError && error.code === 'peer_pair_not_found') return null;
      throw error;
    });
    if (!pair) return null;
    if (pair.peerDeviceId !== deviceId) throw new PeerTrustError('peer_resource_denied');
    if (pair.state !== 'paired' || !pair.acknowledged || pair.revocationPending)
      throw new PeerTrustError('peer_not_authorized');
    return pair;
  }
  async local(token: string, action: string, input: unknown) {
    const { ownerId } = await this.peer.trust.session(token);
    if (action === 'sessions-list') {
      const selection = PeerSessionDirectoryInputSchema.safeParse(input);
      if (!selection.success) throw new PeerTrustError('peer_request_invalid', 400);
      const pairs = (await this.peer.trust.pairs(token)).filter(
        (pair) =>
          pair.state === 'paired' &&
          pair.acknowledged &&
          !pair.revocationPending &&
          (pair.endpoint || pair.remoteRoute || pair.relayRoutes?.length) &&
          (!selection.data.deviceId || pair.peerDeviceId === selection.data.deviceId)
      );
      const [groups, cloudGroups] = await Promise.all([
        mapDirectoryDevices(pairs.slice(0, 100), async (pair) => {
          const group: PeerSessionDirectoryGroup = {
            deviceId: pair.peerDeviceId,
            pairingId: pair.id,
            label: pair.label,
            state: selection.data.devicesOnly ? 'checking' : 'available',
            sessions: []
          };
          // An incoming relay-only pairing can be a mobile client without a session host.
          if (pair.endpoint || pair.direction === 'outgoing') group.platform = 'desktop';
          if (selection.data.devicesOnly) return group;
          let failed = false,
            requested = false;
          try {
            const ownerPage = await this.readOwnerDirectory(
              pair,
              selection.data.cursor,
              undefined,
              true
            );
            group.platform = 'desktop';
            if (ownerPage) {
              if (!selection.data.cursor && ownerPage.projects) group.projects = ownerPage.projects;
              if (!selection.data.cursor && ownerPage.composer) group.composer = ownerPage.composer;
              group.sessions = ownerPage.sessions.map((session) => ({
                ...session,
                pairingId: pair.id,
                grantId: pair.id
              }));
              if (ownerPage.nextCursor) group.nextCursor = ownerPage.nextCursor;
              if (ownerPage.canCreateSession) group.canCreateSession = true;
              group.sessionsState = group.sessions.length ? 'ready' : 'empty';
              return group;
            }
            if (selection.data.cursor) throw new PeerTrustError('peer_resource_denied');
            const grants = z
              .array(PeerGrantViewSchema)
              .max(100)
              .parse(
                await this.peer.call(pair, '/v1/grants', {
                  version: 1,
                  pairingId: pair.id,
                  action: 'session.access'
                })
              );
            const seen = new Set<string>();
            // Use one real grant, never synthesize a union of independent permissions.
            grants.sort(
              (a, b) =>
                Number(b.session?.actions.includes('input.submit')) -
                  Number(a.session?.actions.includes('input.submit')) ||
                (b.session?.actions.length ?? 0) - (a.session?.actions.length ?? 0)
            );
            for (const grant of grants) {
              if (!grant.session || grant.session.sessionIds.every((id) => seen.has(id))) continue;
              requested = true;
              try {
                const directory = z
                  .object({
                    sessions: z
                      .array(
                        z.object({
                          id: z.uuidv7(),
                          title: z.string(),
                          lifecycle: z.string(),
                          updatedAt: z.string(),
                          liveRun: peerSessionLiveRunSchema.optional(),
                          grantId: z.uuidv7(),
                          actions: z.array(z.string())
                        })
                      )
                      .max(3200)
                  })
                  .parse(
                    await this.requestWithCredential(pair, grant.id, '/v1/sessions/directory', {
                      version: 1,
                      pairingId: pair.id,
                      grantId: grant.id,
                      targetDeviceId: pair.peerDeviceId
                    })
                  );
                for (const session of directory.sessions) {
                  if (
                    !grant.session.sessionIds.includes(session.id) ||
                    session.grantId !== grant.id ||
                    seen.has(session.id)
                  )
                    continue;
                  seen.add(session.id);
                  group.sessions.push({
                    ...session,
                    pairingId: pair.id,
                    actions: grant.session.actions
                  });
                }
              } catch {
                failed = true;
              }
            }
            group.sessionsState = failed
              ? group.sessions.length
                ? 'partial'
                : 'unavailable'
              : group.sessions.length
                ? 'ready'
                : requested
                  ? 'empty'
                  : 'not-shared';
          } catch (error) {
            group.state = directoryFailure(error);
            group.sessionsState = 'unavailable';
          }
          return group;
        }),
        this.clouds?.list(ownerId, selection.data) ?? []
      ]);
      return { groups: mergeDirectoryGroups([...groups, ...cloudGroups]) };
    }
    if (action === 'sessions-create') {
      const parsed = PeerSessionCreateInputSchema.safeParse(input);
      if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
      const request = parsed.data;
      const pair = await this.targetPair(token, request.pairingId, request.deviceId);
      if (!pair) {
        const result = await this.clouds?.create(ownerId, request);
        if (result) return result;
        throw new PeerTrustError('peer_pair_not_found', 404);
      }
      if (request.projectId) {
        const directory = await this.readOwnerDirectory(pair, undefined, undefined, true);
        if (!directory?.canCreateSession || !directory.composer?.projectCreation)
          throw new PeerTrustError('peer_resource_denied');
      }
      return PeerSessionCreateResultSchema.parse(
        await this.peer.call(pair, '/v1/sessions/owner/create', { version: 1, ...request })
      );
    }
    const parsed = PeerSessionRequestSchema.safeParse(input);
    if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
    const request = parsed.data;
    peerSessionOperation(request);
    const pair = await this.targetPair(token, request.pairingId, request.targetDeviceId);
    const dispatch = async (value: PeerSessionRequest) => {
      if (!pair) {
        const cloud = await this.clouds?.request(ownerId, value);
        if (cloud) return cloud;
        throw new PeerTrustError('peer_pair_not_found', 404);
      }
      const path = sessionPeerPath(value);
      return PeerSessionResponseSchema.parse(
        value.grantId === pair.id
          ? await this.peer.call(pair, path, value)
          : await this.requestWithCredential(pair, value.grantId, path, value)
      );
    };
    try {
      return await dispatch(request);
    } catch (error) {
      if (
        request.method !== 'GET' ||
        request.path !== `/api/v1/sessions/${request.sessionId}/items` ||
        request.query.conversation !== '1' ||
        !(error instanceof PeerTrustError) ||
        error.statusCode !== 400 ||
        error.code !== 'peer_request_invalid'
      )
        throw error;
      const { conversation: _conversation, ...query } = request.query;
      return dispatch({ ...request, query });
    }
  }
}

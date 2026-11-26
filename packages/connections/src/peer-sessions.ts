import { z } from 'zod';
import {
  peerSessionAttachmentPayloads,
  type PeerSessionAttachmentOperation,
  PeerCredentialSchema,
  PeerGrantViewSchema,
  PeerSessionRequestSchema,
  PeerSessionResponseSchema,
  PeerSessionDirectoryInputSchema,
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
export interface PeerSessionOwner {
  attachmentsAvailable?: boolean;
  validate(
    sessionIds: string[],
    actions?: NonNullable<PeerGrant['session']>['actions']
  ): Promise<void>;
  request(
    request: PeerSessionRequest,
    binding: PeerSessionBinding
  ): Promise<{ status: number; body: unknown }>;
}

/** An explicit operation allowlist; this is never an arbitrary HTTP tunnel. */
export function peerSessionOperation(
  request: PeerSessionRequest
): NonNullable<PeerGrant['session']>['actions'][number] {
  const base = `/api/v1/sessions/${request.sessionId}`;
  const { method, path, query, body } = request;
  if (
    query.conversation !== undefined &&
    (method !== 'GET' || path !== `${base}/items` || query.conversation !== '1')
  )
    throw new PeerTrustError('peer_request_invalid', 400);
  if (
    method === 'GET' &&
    path === base + '/kee' &&
    z
      .strictObject({
        digest: z.string().regex(/^[a-f0-9]{64}$/),
        part: z.string().regex(/^[0-9]{1,3}$/)
      })
      .safeParse(query).success &&
    body === undefined
  )
    return 'kee.read';
  if (
    method === 'GET' &&
    path === base + '/kee' &&
    z.strictObject({ challenge: z.string().regex(/^[a-f0-9]{32}$/) }).safeParse(query).success &&
    body === undefined
  )
    return 'kee.read';
  if (
    method === 'GET' &&
    path === base + '/kee/snapshot' &&
    z
      .strictObject({
        stream: z.uuidv7(),
        revision: z.string().regex(/^[1-9]\d*$/),
        part: z.string().regex(/^\d{1,4}$/)
      })
      .safeParse(query).success &&
    body === undefined
  )
    return 'kee.read';
  if (method === 'POST' && path === base + '/kee/sync' && !Object.keys(query).length)
    return 'kee.sync';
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
  if (method === 'POST' && path === base + '/kee/guidance' && !Object.keys(query).length)
    return 'kee.guide';
  if (method === 'POST' && path === base + '/kee/contributions' && !Object.keys(query).length)
    return 'kee.contribute';
  if (
    method === 'GET' &&
    path === base + '/kee' &&
    !Object.keys(query).length &&
    body === undefined
  )
    return 'kee.read';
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
    [base, `${base}/items`, `${base}/events`, `${base}/fork-origin`].includes(path)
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
        expectedControlRevision: z.number().int().nonnegative().optional(),
        targetRunId: z.uuidv7().optional(),
        attachmentVersionIds: z.array(z.uuidv7()).max(64).optional()
      })
      .safeParse(body);
    if (!input.success) throw new PeerTrustError('peer_request_invalid', 400);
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

/** Connection adapter over the original Session owner; no conversation or execution state. */
export class PeerSessions implements PeerSessionPort {
  get attachmentsAvailable() {
    return this.owner.attachmentsAvailable === true;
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
    private readonly owner: PeerSessionOwner,
    private readonly clouds?: ConnectedPeerSessions
  ) {}
  async validateScope(token: string, scope: NonNullable<PeerGrant['session']>) {
    await this.peer.trust.session(token);
    await this.owner.validate(scope.sessionIds, scope.actions);
  }
  async remote(
    deviceId: string,
    certificate: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ) {
    if (!token) throw new PeerTrustError('peer_use_credential_required', 401);
    if (path === '/v1/sessions/directory') {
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
          await this.owner.validate([sessionId], ['read']);
          const response = await this.owner.request(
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
            }
          );
          const detail = response.body as {
            session?: { id: string; title: string; lifecycle: string; updatedAt: string };
          };
          if (response.status === 200 && detail.session?.id === sessionId)
            sessions.push({
              id: sessionId,
              title: detail.session.title,
              lifecycle: detail.session.lifecycle,
              updatedAt: detail.session.updatedAt,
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
    if (!['/v1/sessions/request', '/v1/sessions/attachments'].includes(path))
      throw new PeerTrustError('peer_operation_unavailable', 404);
    const parsed = PeerSessionRequestSchema.safeParse(body);
    if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
    const request = parsed.data;
    if (request.targetDeviceId !== deviceId) throw new PeerTrustError('peer_resource_denied');
    const operation = peerSessionOperation(request);
    const attachment = request.path.startsWith(
      `/api/v1/sessions/${request.sessionId}/attachments/`
    );
    if (attachment !== (path === '/v1/sessions/attachments'))
      throw new PeerTrustError('peer_request_invalid', 400);
    if (attachment && !this.attachmentsAvailable)
      throw new PeerTrustError('peer_operation_unavailable', 501);
    const check = async () => {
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
        !grant.session.actions.includes(operation)
      )
        throw new PeerTrustError('peer_resource_denied');
      if (
        request.method === 'POST' &&
        request.path === '/api/v1/session-inputs' &&
        ((request.body as { attachmentVersionIds?: string[] })?.attachmentVersionIds?.length ?? 0) >
          0 &&
        !grant.session.actions.includes('attachment.submit')
      )
        throw new PeerTrustError('peer_resource_denied');
      return grant;
    };
    const grant = await check();
    await this.owner.validate([request.sessionId], [operation]);
    if (
      request.path.endsWith('/controls') &&
      (request.body as { action?: string })?.action === 'stop'
    )
      request.body = { ...(request.body as Record<string, unknown>), scope: 'run' };
    const result = await this.owner.request(request, {
      pairingId: grant.pairingId,
      grantId: grant.id,
      revision: grant.revision,
      deviceId: certificate.deviceId,
      sessionId: request.sessionId
    });
    try {
      await check();
    } catch {
      throw new PeerTrustError('peer_authorization_changed_after_dispatch', 503);
    }
    if (
      request.method === 'GET' &&
      request.path === `/api/v1/sessions/${request.sessionId}` &&
      result.status === 200 &&
      result.body &&
      typeof result.body === 'object'
    ) {
      const detail = result.body as { role: string; session: Record<string, unknown> };
      detail.role =
        grant.session!.actions.includes('input.submit') && ['owner', 'editor'].includes(detail.role)
          ? 'editor'
          : 'viewer';
      const label = (await this.peer.trust.configured())?.device.label;
      detail.session = {
        ...detail.session,
        remoteAccess: { deviceId, label, actions: grant.session!.actions }
      };
    }
    return result;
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
          if (selection.data.devicesOnly) return group;
          let failed = false,
            requested = false;
          try {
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
              if (
                !grant.session ||
                (selection.data.kee &&
                  !grant.session.actions.includes('kee.read') &&
                  !grant.session.actions.includes('kee.contribute') &&
                  !grant.session.actions.includes('kee.sync')) ||
                (!selection.data.kee && grant.session.sessionIds.every((id) => seen.has(id)))
              )
                continue;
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
                    (!selection.data.kee && seen.has(session.id))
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
        this.clouds?.list(ownerId, selection.data.kee, selection.data) ?? []
      ]);
      return { groups: mergeDirectoryGroups([...groups, ...cloudGroups], selection.data.kee) };
    }
    const parsed = PeerSessionRequestSchema.safeParse(input);
    if (!parsed.success) throw new PeerTrustError('peer_request_invalid', 400);
    const request = parsed.data;
    peerSessionOperation(request);
    const connected = await this.clouds?.request(ownerId, request);
    if (connected)
      return peerSessionOperation(request) === 'kee.read'
        ? { ...connected, transport: 'enterprise' }
        : connected;
    const pair = await this.peer.trust.owned(token, request.pairingId);
    if (pair.peerDeviceId !== request.targetDeviceId)
      throw new PeerTrustError('peer_resource_denied');
    if (pair.state !== 'paired') throw new PeerTrustError('peer_not_authorized');
    const response = PeerSessionResponseSchema.parse(
      await this.requestWithCredential(
        pair,
        request.grantId,
        request.path.includes('/attachments/')
          ? '/v1/sessions/attachments'
          : '/v1/sessions/request',
        request
      )
    );
    return peerSessionOperation(request) === 'kee.read'
      ? { ...response, transport: 'device' }
      : response;
  }
}

import { z } from 'zod';
import {
  PeerSessionCreateInputSchema,
  PeerSessionCreateResultSchema,
  PeerSessionResponseSchema,
  peerSessionComposerSchema,
  peerSessionOverviewSchema,
  omitRetiredKeeGrantFields,
  type PeerSessionDirectoryGroup
} from '@keeco/contracts';
import { directoryFailure, mapDirectoryDevices } from './session-directory.js';
import {
  PeerTrustError,
  type AccountConnection,
  type OutboundCredentialPort,
  type AccountConnections
} from '@keeco/identity/portable';
import { peerSessionOperation, type PeerSessionRequest } from './peer-sessions.js';

const directorySchema = z.preprocess(
  omitRetiredKeeGrantFields,
  z.strictObject({
    deviceId: z.uuidv7(),
    accountId: z.uuidv7(),
    sourceDeviceId: z.uuidv7(),
    accountPairingId: z.uuidv7().optional(),
    composer: peerSessionComposerSchema.optional(),
    canCreateSession: z.boolean().optional(),
    nextCursor: z.string().min(1).max(256).nullable().optional(),
    sessions: z
      .array(
        peerSessionOverviewSchema.safeExtend({
          pairingId: z.uuidv7(),
          grantId: z.uuidv7(),
          actions: z.array(
            z.enum([
              'read',
              'input.submit',
              'control.stop',
              'approval.respond',
              'attachment.submit'
            ])
          )
        })
      )
      .max(3200)
  })
);

// A connection row ID alone does not identify its current authority: a
// reconnect can replace the remote account, device credential or endpoint.
const authorityKey = (connection: AccountConnection): string =>
  JSON.stringify([
    connection.id,
    connection.ownerId,
    connection.accountId,
    connection.deviceId,
    connection.instanceId,
    connection.baseUrl,
    connection.targetScope
  ]);

/** Uses the original account links and sealed device credentials. No cookie,
 * account merge, new node, or fallback to a different cloud. */
export class ConnectedPeerSessions {
  private readonly directories = new Map<
    string,
    {
      authority: string;
      expiresAt: number;
      sessions: z.infer<typeof directorySchema>['sessions'];
      accountPairingId: string | undefined;
    }
  >();
  constructor(
    private readonly deps: {
      links: Pick<AccountConnections, 'list'>;
      credentials: Pick<OutboundCredentialPort, 'outboundCredentialOf'>;
      verifyInstance(connection: AccountConnection): Promise<void>;
      fetchImpl?: typeof fetch;
    }
  ) {}

  private async call(
    connection: AccountConnection,
    path: string,
    body: unknown,
    timeoutMs = 15_000
  ) {
    const authority = authorityKey(connection);
    const current = (await this.deps.links.list(connection.ownerId)).find(
      (item) => authorityKey(item) === authority && item.state === 'connected'
    );
    if (!current?.instanceId) throw new PeerTrustError('peer_not_authorized');
    await this.deps.verifyInstance(current);
    const credential = await this.deps.credentials.outboundCredentialOf(current.targetScope);
    if (
      credential?.kind !== 'ok' ||
      new URL(credential.baseUrl).href !== new URL(current.baseUrl).href
    )
      throw new PeerTrustError('peer_not_authorized');
    if (
      !(await this.deps.links.list(current.ownerId)).some(
        (item) => item.state === 'connected' && authorityKey(item) === authority
      )
    )
      throw new PeerTrustError('peer_not_authorized');
    const response = await (this.deps.fetchImpl ?? fetch)(
      `${new URL(current.baseUrl).origin}${path}`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'content-type': 'application/json',
          'x-keeco-peer-session-create': '1',
          authorization: `Bearer ${credential.deviceKey}`
        },
        body: JSON.stringify(body)
      }
    );
    const status = response.status >= 400 && response.status <= 599 ? response.status : 503;
    const refusal = () =>
      new PeerTrustError(
        status === 401 || status === 403
          ? 'peer_resource_denied'
          : status === 429
            ? 'peer_rate_limited'
            : status === 413
              ? 'peer_response_too_large'
              : 'peer_service_unavailable',
        status
      );
    if (!response.body) throw refusal();
    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let size = 0,
      text = '';
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 192 * 1024) throw new PeerTrustError('peer_response_too_large', 413);
        text += decoder.decode(chunk.value, { stream: true });
      }
      text += decoder.decode();
    } finally {
      await reader.cancel();
    }
    // A local disconnect during a request must not publish its result into the UI.
    if (
      !(await this.deps.links.list(current.ownerId)).some(
        (item) => item.state === 'connected' && authorityKey(item) === authority
      )
    )
      throw new PeerTrustError('peer_not_authorized');
    if (!response.ok) {
      let code: unknown;
      try {
        code = JSON.parse(text)?.error?.code;
      } catch {
        /* Some gateways return plain text. */
      }
      if (typeof code === 'string' && /^peer_[a-z_]{1,60}$/.test(code))
        throw new PeerTrustError(code, status);
      throw refusal();
    }
    return JSON.parse(text) as unknown;
  }

  private async readDirectory(
    connection: AccountConnection,
    cursor?: string,
    includeContext = false
  ) {
    const read = (context: boolean, composer = false) => {
      const query = new URLSearchParams({
        scope: 'account',
        ...(context ? { context: 'true', metadata: 'true' } : {}),
        ...(composer ? { composer: 'true' } : {}),
        ...(cursor ? { cursor } : {})
      });
      return this.call(connection, '/api/v1/device-resources/sessions?' + query, {
        targetDeviceId: connection.instanceId
      }).then((body) => directorySchema.parse(body));
    };
    const overview = async () => {
      if (!cursor) {
        try {
          return await read(true, true);
        } catch (error) {
          if (!(
            error instanceof z.ZodError ||
            (error instanceof PeerTrustError && [400, 413].includes(error.statusCode))
          ))
            throw error;
        }
      }
      return read(true);
    };
    const result = includeContext
      ? await overview().catch((error: unknown) => {
          if (
            error instanceof z.ZodError ||
            (error instanceof PeerTrustError &&
              [400, 404, 413, 500, 501, 503, 504].includes(error.statusCode))
          )
            return read(false);
          throw error;
        })
      : await read(false);
    if (
      result.deviceId !== connection.instanceId ||
      result.accountId !== connection.accountId ||
      result.sourceDeviceId !== connection.deviceId ||
      (!result.accountPairingId &&
        (result.composer || result.sessions.some((session) => session.scheduledTask))) ||
      (result.accountPairingId &&
        result.sessions.some(
          (session) =>
            session.pairingId !== result.accountPairingId ||
            session.grantId !== result.accountPairingId
        ))
    )
      throw new PeerTrustError('peer_resource_denied');
    if (!cursor)
      this.directories.set(connection.id, {
        authority: authorityKey(connection),
        expiresAt: Date.now() + 30000,
        sessions: result.sessions,
        accountPairingId: result.accountPairingId
      });
    return result;
  }

  async list(
    accountId: string,
    selection: {
      deviceId?: string | undefined;
      devicesOnly?: boolean | undefined;
      cursor?: string | undefined;
    } = {}
  ) {
    const connections = (await this.deps.links.list(accountId))
      .filter(
        (link) =>
          link.state === 'connected' &&
          link.instanceId &&
          (!selection.deviceId || link.instanceId === selection.deviceId)
      )
      .slice(0, 100);
    return mapDirectoryDevices(connections, async (connection) => {
      const group: PeerSessionDirectoryGroup = {
        deviceId: connection.instanceId!,
        pairingId: '',
        label: new URL(connection.baseUrl).host,
        platform: 'web',
        state: selection.devicesOnly ? 'checking' : 'available',
        sessions: []
      };
      if (selection.devicesOnly) return group;
      try {
        const result = await this.readDirectory(connection, selection.cursor, true);
        group.sessions = result.sessions;
        if (result.accountPairingId) group.pairingId = result.accountPairingId;
        if (result.accountPairingId && !selection.cursor && result.composer)
          group.composer = result.composer;
        if (result.accountPairingId && result.canCreateSession) group.canCreateSession = true;
        if (result.nextCursor) group.nextCursor = result.nextCursor;
        group.sessionsState = result.sessions.length
          ? 'ready'
          : result.accountPairingId
            ? 'empty'
            : 'not-shared';
      } catch (error) {
        if (directoryFailure(error) === 'blocked') this.directories.delete(connection.id);
        group.state = directoryFailure(error);
        group.sessionsState = 'unavailable';
      }
      return group;
    });
  }

  private async pairingConnection(accountId: string, deviceId: string, pairingId: string) {
    const candidates = (await this.deps.links.list(accountId)).filter(
      (link) =>
        link.ownerId === accountId && link.instanceId === deviceId && link.state === 'connected'
    );
    if (candidates.length <= 1) return candidates[0];
    const matches = (directory: {
      accountPairingId?: string | undefined;
      sessions: { pairingId: string }[];
    }) =>
      directory.accountPairingId === pairingId ||
      directory.sessions.some((row) => row.pairingId === pairingId);
    const known = candidates.find((link) => {
      const directory = this.directories.get(link.id);
      return directory && directory.authority === authorityKey(link) && matches(directory);
    });
    if (known) return known;
    let failure: unknown;
    for (const connection of candidates) {
      try {
        if (matches(await this.readDirectory(connection))) return connection;
      } catch (error) {
        failure = error;
      }
    }
    throw failure ?? new PeerTrustError('peer_resource_denied');
  }

  async create(accountId: string, input: z.infer<typeof PeerSessionCreateInputSchema>) {
    const request = PeerSessionCreateInputSchema.parse(input);
    const connection = await this.pairingConnection(accountId, request.deviceId, request.pairingId);
    if (!connection) return null;
    const directory = await this.readDirectory(connection, undefined, !!request.projectId);
    if (
      directory.accountPairingId !== request.pairingId ||
      !directory.canCreateSession ||
      (request.projectId && !directory.composer?.projectCreation)
    )
      throw new PeerTrustError('peer_resource_denied');
    return PeerSessionCreateResultSchema.parse(
      await this.call(connection, '/api/v1/device-resources/sessions-create', {
        ...request,
        accountId: connection.accountId,
        sourceDeviceId: connection.deviceId
      })
    );
  }

  async request(accountId: string, request: PeerSessionRequest) {
    const operation = peerSessionOperation(request);
    const connection = await this.pairingConnection(
      accountId,
      request.targetDeviceId,
      request.pairingId
    );
    if (!connection) return null;
    const dispatch = async () =>
      PeerSessionResponseSchema.parse(
        await this.call(
          connection,
          '/api/v1/device-resources/session-request',
          request,
          request.method === 'POST' && request.path === '/api/v1/session-inputs'
            ? 120_000
            : undefined
        )
      );
    let directory = this.directories.get(connection.id);
    const knownPath =
      directory &&
      directory.authority === authorityKey(connection) &&
      (directory.accountPairingId === request.pairingId ||
        directory.sessions.some(
          (row) =>
            row.id === request.sessionId &&
            row.grantId === request.grantId &&
            row.pairingId === request.pairingId &&
            row.actions.includes(operation)
        ));
    if (
      !directory ||
      directory.authority !== authorityKey(connection) ||
      (!knownPath && directory.expiresAt <= Date.now())
    ) {
      try {
        await this.readDirectory(connection);
        directory = this.directories.get(connection.id);
      } catch (error) {
        // A saved read can go to its one verified instance. The owner checks the exact pairing and grant.
        if (
          request.method === 'GET' &&
          !directory &&
          error instanceof PeerTrustError &&
          [500, 502, 503, 504].includes(error.statusCode)
        )
          return dispatch();
        throw error;
      }
    }
    if (!directory) return null;
    if (request.grantId === request.pairingId) {
      if (directory.accountPairingId !== request.pairingId)
        throw new PeerTrustError('peer_resource_denied');
    } else {
      const selected = directory.sessions.find(
        (session) =>
          session.id === request.sessionId &&
          session.pairingId === request.pairingId &&
          session.grantId === request.grantId
      );
      // Keep old links working on newer servers that advertise the account
      // directory. The server still checks the original grant for those links.
      if (!selected && directory.accountPairingId !== request.pairingId) return null;
      if (selected && !selected.actions.includes(operation))
        throw new PeerTrustError('peer_resource_denied');
    }
    return dispatch();
  }
}

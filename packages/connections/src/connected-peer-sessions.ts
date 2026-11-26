import { z } from 'zod';
import { PeerSessionResponseSchema, type PeerSessionDirectoryGroup } from '@keeco/contracts';
import { directoryFailure, mapDirectoryDevices } from './session-directory.js';
import {
  PeerTrustError,
  type AccountConnection,
  type OutboundCredentialPort,
  type SqliteAccountConnections
} from '@keeco/identity/portable';
import { peerSessionOperation, type PeerSessionRequest } from './peer-sessions.js';

const directorySchema = z.strictObject({
  deviceId: z.uuidv7(),
  accountId: z.uuidv7(),
  sourceDeviceId: z.uuidv7(),
  sessions: z
    .array(
      z.strictObject({
        id: z.uuidv7(),
        title: z.string(),
        lifecycle: z.string(),
        updatedAt: z.string(),
        pairingId: z.uuidv7(),
        grantId: z.uuidv7(),
        keeIdentity: z.string().optional(),
        actions: z.array(
          z.enum([
            'read',
            'input.submit',
            'control.stop',
            'approval.respond',
            'attachment.submit',
            'kee.read',
            'kee.contribute',
            'kee.guide',
            'kee.sync'
          ])
        )
      })
    )
    .max(3200)
});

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
    { authority: string; expiresAt: number; sessions: z.infer<typeof directorySchema>['sessions'] }
  >();
  constructor(
    private readonly deps: {
      links: Pick<SqliteAccountConnections, 'list'>;
      credentials: Pick<OutboundCredentialPort, 'outboundCredentialOf'>;
      verifyInstance(connection: AccountConnection): Promise<void>;
      fetchImpl?: typeof fetch;
    }
  ) {}

  private async call(connection: AccountConnection, path: string, body: unknown) {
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
        signal: AbortSignal.timeout(15000),
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${credential.deviceKey}`
        },
        body: JSON.stringify(body)
      }
    );
    if (!response.ok || !response.body)
      throw new PeerTrustError(
        'peer_resource_denied',
        response.status === 401 ? 401 : response.status === 403 ? 403 : 503
      );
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
    return JSON.parse(text) as unknown;
  }

  async list(
    accountId: string,
    kee?: boolean,
    selection: { deviceId?: string | undefined; devicesOnly?: boolean | undefined } = {}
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
        state: selection.devicesOnly ? 'checking' : 'available',
        sessions: []
      };
      if (selection.devicesOnly) return group;
      try {
        const result = directorySchema.parse(
          await this.call(connection, '/api/v1/device-resources/sessions', {
            targetDeviceId: connection.instanceId,
            ...(kee ? { kee: true } : {})
          })
        );
        if (
          result.deviceId !== connection.instanceId ||
          result.accountId !== connection.accountId ||
          result.sourceDeviceId !== connection.deviceId
        )
          throw new PeerTrustError('peer_resource_denied');
        group.sessions = result.sessions;
        group.sessionsState = result.sessions.length ? 'ready' : 'not-shared';
        this.directories.set(connection.id + (kee ? ':kee' : ''), {
          authority: authorityKey(connection),
          expiresAt: Date.now() + 30000,
          sessions: result.sessions
        });
      } catch (error) {
        this.directories.delete(connection.id + (kee ? ':kee' : ''));
        group.state = directoryFailure(error);
        group.sessionsState = 'unavailable';
      }
      return group;
    });
  }

  async request(accountId: string, request: PeerSessionRequest) {
    peerSessionOperation(request);
    const connection = (await this.deps.links.list(accountId)).find(
      (link) => link.instanceId === request.targetDeviceId && link.state === 'connected'
    );
    if (!connection) return null;
    if (connection.state !== 'connected') return null;
    const op = peerSessionOperation(request);
    const kee = op === 'kee.read' || op === 'kee.contribute' || op === 'kee.sync';
    let directory = this.directories.get(connection.id + (kee ? ':kee' : ''));
    if (
      !directory ||
      directory.authority !== authorityKey(connection) ||
      directory.expiresAt <= Date.now()
    ) {
      let result: z.infer<typeof directorySchema>;
      try {
        result = directorySchema.parse(
          await this.call(connection, '/api/v1/device-resources/sessions', {
            targetDeviceId: connection.instanceId,
            ...(kee ? { kee: true } : {})
          })
        );
      } catch {
        return null;
      } // Discovery has no business effect; a separately authorized LAN pair may serve it.
      if (
        result.deviceId !== connection.instanceId ||
        result.accountId !== connection.accountId ||
        result.sourceDeviceId !== connection.deviceId
      )
        throw new PeerTrustError('peer_resource_denied');
      directory = {
        authority: authorityKey(connection),
        expiresAt: Date.now() + 30000,
        sessions: result.sessions
      };
      this.directories.set(connection.id + (kee ? ':kee' : ''), directory);
    }
    const selected = directory.sessions.find(
      (session) =>
        session.id === request.sessionId &&
        session.pairingId === request.pairingId &&
        session.grantId === request.grantId
    );
    if (!selected) return null;
    if (!selected.actions.includes(op)) throw new PeerTrustError('peer_resource_denied');
    if (op === 'kee.sync' || op === 'kee.contribute') {
      const packet = request.body as
        { record?: { identity?: unknown }; header?: { identity?: unknown } } | undefined;
      if (
        !selected.keeIdentity ||
        selected.keeIdentity !==
          (op === 'kee.sync' ? packet?.header?.identity : packet?.record?.identity)
      )
        throw new PeerTrustError('kee_identity_mismatch');
    }
    return PeerSessionResponseSchema.parse(
      await this.call(connection, '/api/v1/device-resources/session-request', request)
    );
  }
}

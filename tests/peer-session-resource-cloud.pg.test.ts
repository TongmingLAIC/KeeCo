import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { DeviceTrustStore, newSessionToken } from '@keeco/identity';
import { createDocumentContentStore, documentDigest, SqlDocumentStore } from '@keeco/document';
import { PgSessionDelegationStore, SqlSessionResourceStore } from '@keeco/session';
import {
  PEER_RESOURCE_CHUNK_BYTES,
  readPeerSessionResource,
  sessionProjectFileReference
} from '@keeco/contracts';
import { pgProjectFiles, pgProjects } from '@keeco/plugins/sessions';
import { postgresEngine } from '@keeco/storage';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';
import { logPgFailures } from './helpers/log-pg-failures.js';

// The host reports a database failure by code only; name the statement behind it.
logPgFailures();

it('reads cloud session deliveries and project file receipts and fences stale or unlinked versions', async () => {
  const world = await cloudCredentialWorld({ maxConnections: 8 });
  try {
    const registration = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'cloud-document@example.test', password: 'isolated-peer-document-2026' }
    });
    expect(registration.statusCode, registration.body).toBe(201);
    const token = decodeURIComponent(world.cookieOf(registration).split('=').slice(1).join('='));
    const engine = postgresEngine(world.pool, { detached: true });
    const devices = new DeviceTrustStore(engine);
    const invitation = await devices.createPairingInvitation({ token, purpose: 'device-connect' });
    const key = newSessionToken();
    await devices.consumePairingInvitation({
      code: invitation.code,
      deviceKey: key,
      metadata: { ip: null, userAgent: 'isolated-file-reader' }
    });
    const principal = (
      await world.pool.query<{ tenantId: string; userId: string }>(
        'SELECT u.tenant_id AS "tenantId",u.id AS "userId" FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1',
        [registration.json().accountId]
      )
    ).rows[0]!;
    const sessionId = newEntityId();
    const sessions = new PgSessionDelegationStore(world.pool);
    await sessions.createSession({
      sessionId,
      tenantId: principal.tenantId,
      workspaceId: 'default',
      ownerType: 'human',
      ownerId: principal.userId,
      title: 'Document',
      now: new Date()
    });
    const documentId = newEntityId();
    const bytes = await readFile(
      new URL('../packages/plugins/src/modules/office/kernel/themes/launch.pptx', import.meta.url)
    );
    const digest = documentDigest(bytes);
    const documents = new SqlDocumentStore(
      engine,
      createDocumentContentStore(world.config.artifacts)
    );
    await documents.commitBatch(principal, documentId, {
      expectedVersion: 0,
      revision: {
        id: documentId,
        version: 1,
        digest,
        content: bytes,
        format: 'pptx',
        sourceName: 'meeting.pptx'
      },
      proposals: [],
      receipt: { key: newEntityId(), digest, response: {} }
    });
    const links = new SqlSessionResourceStore(engine);
    const linkId = newEntityId();
    const reference = { resourceId: 'document:' + documentId, versionRef: 'v1' };
    await links.insertLink(principal, {
      sessionId,
      linkId,
      relation: 'artifact_delivery',
      ...reference,
      sourceRef: 'document',
      audience: 'members',
      sourceInputSeq: 1,
      now: new Date()
    });
    const targetDeviceId = (await world.app.inject('/api/v1/connection-instance')).json()
      .instanceId;
    const read = async (op: string, query: Record<string, string>) => {
      const response = await world.app.inject({
        method: 'POST',
        url: '/api/v1/device-resources/session-request',
        headers: { authorization: 'Bearer ' + key },
        payload: {
          version: 1,
          targetDeviceId,
          pairingId: invitation.invitationId,
          grantId: invitation.invitationId,
          sessionId,
          path: '/api/v1/sessions/' + sessionId + '/' + op,
          method: 'GET',
          query
        }
      });
      expect(response.statusCode, response.body.slice(0, 300)).toBe(200);
      return response.json();
    };
    expect(
      (await read('resource-links', { relation: 'artifact_delivery', activeOnly: 'true' })).body
        .links
    ).toMatchObject([{ linkId, ...reference }]);
    expect((await read('resource-description', reference)).body).toMatchObject({
      documentId,
      documentVersion: 1,
      contentLength: bytes.length
    });
    const content = await readPeerSessionResource(async (offset) => {
      const result = await read('resource-content', { ...reference, offset: String(offset) });
      expect(result.status, JSON.stringify(result.body).slice(0, 300)).toBe(200);
      return result.body;
    });
    expect(Buffer.from(content.bytes).equals(bytes)).toBe(true);
    expect(content.mediaType).toBe(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    );
    await links.unlinkLink(principal, sessionId, linkId, new Date());
    expect(
      (await read('resource-content', { ...reference, offset: String(PEER_RESOURCE_CHUNK_BYTES) }))
        .status
    ).toBe(404);

    const projects = pgProjects(world.pool);
    const project = await projects.create(principal, {
      name: 'Session output',
      description: '',
      commandKey: newEntityId()
    });
    const session = await sessions.getSession(principal, sessionId);
    await projects.assign(principal, sessionId, project.id, session!.revision);
    const files = pgProjectFiles(world.pool);
    const write = { path: 'notes.md', content: 'Private session output', expectedVersion: 0 };
    const file = await files.write(principal, project.id, write);
    const runId = newEntityId();
    const callId = newEntityId();
    const itemId = 'native-call:' + runId + ':' + callId;
    const receipt = {
      kind: 'tool',
      parameters: { operation: 'project.files.write', arguments: { path: file.path } },
      output: JSON.stringify({ isError: false, value: { file } })
    };
    await sessions.foldItemEvent(principal, sessionId, {
      itemId,
      kind: 'call',
      parentItemId: null,
      throughSeq: 1,
      audience: 'members',
      now: new Date(),
      payload: {
        kind: 'tool',
        runId,
        callId,
        tool: 'project.files.write',
        status: 'succeeded',
        sourceInputSeq: 1,
        firstSeq: '1',
        detail: JSON.stringify(receipt)
      }
    });
    const projectRef = sessionProjectFileReference(itemId, file.version, file.digest);
    await world.pool.query(
      `INSERT INTO session_items(id, session_id, tenant_id, kind, audience, revision, through_seq, payload, updated_at)
       SELECT 'call:later-' || seq, $1, $2, 'call', 'members', 1, seq,
              '{"tool":"project.files.read","status":"succeeded"}'::jsonb, now()
       FROM generate_series(2, 1100) AS seq`,
      [sessionId, principal.tenantId]
    );
    const list = await read('resource-links', {
      relation: 'artifact_delivery',
      activeOnly: 'true'
    });
    expect(list.statusCode, JSON.stringify(list.body).slice(0, 300)).toBe(200);
    expect(list.body.links).toEqual([
      expect.objectContaining({ ...projectRef, projectFilePath: write.path })
    ]);
    const readSavedFile = (ref = projectRef) => read('resource-content', { ...ref, offset: '0' });
    const saved = await readSavedFile();
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(Buffer.from(saved.body.data, 'base64').toString()).toBe(write.content);
    const absent = sessionProjectFileReference(
      'native-call:' + runId + ':' + newEntityId(),
      file.version,
      file.digest
    );
    expect((await readSavedFile(absent)).status).toBe(404);
    await files.write(principal, project.id, {
      ...write,
      expectedVersion: file.version,
      content: 'Updated outside the session'
    });
    expect((await readSavedFile()).status).toBeGreaterThanOrEqual(400);
  } finally {
    await world.close();
  }
}, 240000);

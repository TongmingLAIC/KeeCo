import { newEntityId } from '@keeco/ids';
import { withRetiredTables } from './helpers/retired-execution/historical-schema.js';
import { testDocumentContent } from './helpers/document-content.js';
/** Historical metadata remains readable under Session membership; retired writes stay closed. */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { pgSessionStore } from '@keeco/session';
import {
  LegacyCollaborationResourceService,
  DocumentResourceSources,
  DocumentHostAttachments,
  PgCollaborationResources
} from './helpers/retired-execution/index.js';
import { SqlDocumentStore, documentDigest, type DocumentActor } from '@keeco/document';
import { ArtifactService, InMemoryBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { registerCollaborationResourceRoutes } from './helpers/retired-api/collaboration-resources.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('historical resource catalog with Session authority', () => {
  it('preserves metadata and paged history across restart, rechecks membership and keeps source ownership independent', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Integration database required');
    const schema = `resources_${randomBytes(8).toString('hex')}`;
    const current = createPool({ ...config.database, schema }, () => {});
    const historical = await withRetiredTables({ ...config.database, schema });
    const pool = historical.reader;
    const app = Fastify();
    const owner = { tenantId: 'tenant', userId: 'owner' };
    const peer = { ...owner, userId: 'peer' };
    const cid = 'historical-collaboration';
    let reader: string | null = owner.userId;
    try {
      await migrate(current, resolve('migrations'), schema, { throughVersion: '0202' });
      // Historical SQL fixture only: live product writes use the Session API.
      await historical.legacy.query(
        `INSERT INTO collaborations(id,tenant_id,workspace_id,kind,purpose,title,created_at,updated_at)
        VALUES($1,$2,'default','group','general','History',now(),now())`,
        [cid, owner.tenantId]
      );
      const session = { id: cid };
      await current.query(
        "INSERT INTO sessions(id,tenant_id,workspace_id,owner_id,title) VALUES($1,$2,'default',$3,'History')",
        [cid, owner.tenantId, owner.userId]
      );
      await current.query(
        "INSERT INTO session_memberships(id,session_id,tenant_id,principal_type,principal_id,role,history_grant) VALUES($4,$1,$2,'human',$3,'owner',true)",
        [cid, owner.tenantId, owner.userId, newEntityId()]
      );
      // Preserve a pre-retirement alias for the historical reader.
      await pool.query(
        "INSERT INTO session_aliases(tenant_id,source_kind,source_id,session_id) VALUES($1,'collaboration',$2,$3)",
        [owner.tenantId, cid, session.id]
      );
      await migrateTestSchema(current, schema);
      const sessions = pgSessionStore(current);
      await sessions.addMembership({
        tenantId: owner.tenantId,
        sessionId: session.id,
        principalType: 'human',
        principalId: peer.userId,
        role: 'viewer',
        historyGrant: true,
        now: new Date()
      });
      const documents = new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool));
      const meta = new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool));
      const attachments = new DocumentHostAttachments(
        new ArtifactService(meta, new InMemoryBlobStore()),
        meta
      );
      const sources = new DocumentResourceSources(documents, attachments);
      const catalog = () =>
        new LegacyCollaborationResourceService(new PgCollaborationResources(pool), sources);
      async function seedDocument(actor: DocumentActor, text: string) {
        const content = Buffer.from(text),
          digest = documentDigest(content);
        await documents.commitBatch(actor, 'shared-document-id', {
          expectedVersion: 0,
          revision: {
            id: 'shared-document-id',
            version: 1,
            content,
            digest,
            format: 'markdown',
            sourceName: 'draft.md'
          },
          proposals: [],
          receipt: { key: 'first', digest, response: { version: 1 } }
        });
        return `sha256:${digest}`;
      }
      const digest = await seedDocument(owner, 'owner document bytes');
      const snapshots = Array.from({ length: 55 }, (_, index) => ({
        id: 'historic-resource',
        collaborationId: cid,
        revision: index + 1,
        kind: 'artifact',
        type: 'document',
        title: index ? 'Final human title' : 'Human title',
        summary: 'searchable summary\n第二行说明',
        status: 'reviewing',
        folderPath: 'Human folder',
        tags: ['team', 'reviewed'],
        sourceOwnerId: owner.userId,
        createdBy: owner.userId,
        updatedBy: index ? peer.userId : owner.userId,
        source: {
          kind: 'document' as const,
          id: 'shared-document-id',
          version: 1,
          digest,
          name: 'draft.md'
        },
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-02T00:00:00.000Z'
      }));
      const latest = snapshots.at(-1)!;
      await pool.query(
        `INSERT INTO collaboration_resources(tenant_id,collaboration_id,id,kind,source_kind,source_id,revision,snapshot,updated_at)
        VALUES($1,$2,$3,'artifact','document','shared-document-id',55,$4,now())`,
        [owner.tenantId, cid, latest.id, latest]
      );
      for (const snapshot of snapshots)
        await pool.query(
          `INSERT INTO collaboration_resource_revisions
        (tenant_id,collaboration_id,resource_id,revision,snapshot) VALUES($1,$2,$3,$4,$5)`,
          [owner.tenantId, cid, latest.id, snapshot.revision, snapshot]
        );
      app.decorateRequest('sessionPrincipal', null);
      app.addHook('onRequest', async (request) => {
        request.sessionPrincipal = reader
          ? ({ user: { id: reader, tenantId: owner.tenantId } } as never)
          : null;
      });
      registerCollaborationResourceRoutes(app, catalog());
      const listUrl = `/api/v1/collaboration-resources?collaborationId=${cid}&kind=artifact&limit=1&query=SEARCHABLE`;
      const listed = await app.inject({ url: listUrl });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json()).toEqual({ data: [latest], total: 1, hasMore: false });
      expect((await app.inject({ url: `${listUrl}&offset=2` })).json()).toMatchObject({
        total: 1,
        data: []
      });
      expect(
        (await app.inject({ url: listUrl.replace('limit=1', 'limit=0') })).json()
      ).toMatchObject({ total: 1, data: [] });
      expect((await app.inject({ url: listUrl.replace('SEARCHABLE', '%25') })).json().total).toBe(
        0
      );
      const historyUrl = `/api/self/v1/collaboration-resource-history?collaborationId=${cid}&resourceId=${latest.id}`;
      const history = await app.inject({ url: historyUrl });
      expect(history.statusCode).toBe(200);
      expect(history.json().data).toEqual(snapshots.slice(5).reverse());
      expect((await app.inject({ url: `${historyUrl}&beforeRevision=6` })).json().data).toEqual(
        snapshots.slice(0, 5).reverse()
      );
      expect((await app.inject({ url: historyUrl.replace(latest.id, 'missing') })).statusCode).toBe(
        404
      );
      // Reconstructed service reads exact preserved metadata, including the
      // original source owner; it never repairs or advances historical rows.
      expect((await catalog().history(owner, cid, latest.id))[0]).toEqual(latest);
      reader = peer.userId;
      expect((await app.inject({ url: listUrl })).json().data).toEqual([latest]);
      reader = 'foreign';
      expect((await app.inject({ url: listUrl })).statusCode).toBe(403);
      expect((await app.inject({ url: historyUrl })).statusCode).toBe(403);
      reader = null;
      expect((await app.inject({ url: listUrl })).statusCode).toBe(401);
      reader = owner.userId;
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/self/v1/collaboration-resources',
            payload: latest
          })
        ).statusCode
      ).toBe(410);
      expect((await catalog().history(owner, cid, latest.id))[0]).toEqual(latest);
      await sessions.removeMembership(
        { tenantId: owner.tenantId },
        session.id,
        'human',
        peer.userId,
        new Date()
      );
      reader = peer.userId;
      expect((await app.inject({ url: listUrl })).statusCode).toBe(403);
      expect((await app.inject({ url: historyUrl })).statusCode).toBe(403);

      // Same-named peer documents cannot verify the historical owner's digest.
      const peerDigest = await seedDocument(peer, 'peer document bytes');
      expect(peerDigest).not.toBe(digest);
      await expect(sources.verify(peer, latest.source)).rejects.toMatchObject({
        code: 'resource_invalid'
      });
      expect(await sources.verify(owner, latest.source)).toMatchObject({
        digest,
        name: 'draft.md'
      });
      await attachments.publish(owner, {
        id: 'attachment-one',
        name: 'actual.txt',
        mediaType: 'text/plain',
        content: Buffer.from('artifact bytes')
      });
      const attachment = await attachments.metadata(owner, 'attachment-one');
      const untrusted = {
        kind: 'attachment' as const,
        id: 'attachment-one',
        version: 1,
        digest: attachment.digest,
        name: 'forged.txt',
        mediaType: 'forged/type',
        sizeBytes: 999
      };
      expect(await sources.verify(owner, untrusted)).toMatchObject({
        name: 'actual.txt',
        mediaType: 'text/plain',
        sizeBytes: 14
      });
      await expect(sources.verify(peer, untrusted)).rejects.toMatchObject({
        code: 'resource_invalid'
      });
    } finally {
      await app.close();
      await historical.close();
      await dropTestSchema(current, schema);
      await current.end();
    }
  });
});

/** C5: historical projection endpoints stay retired; live repair uses Session authority.
 * Native Office execution is covered by person-document-execution.pg.test.ts. */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  SqlSessionResourceStore,
  SessionResources,
  reconcileSessionDocumentVersions,
  type SessionActorRef,
  pgSessionStore
} from '@keeco/session';
import type {
  CollaborationResourceService,
  CollaborationResourceProjection
} from './helpers/retired-execution/index.js';
import {
  SessionResourceAuthority,
  SqlDocumentRevisionSource
} from '../packages/execution-plane/src/session-resource-authority.js';
import { registerCollaborationResourceRoutes } from './helpers/retired-api/collaboration-resources.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;

describePg('Session resource repair after collaboration projection retirement', () => {
  it('recovers a committed document after restart, preserves fixed references and refuses forged authority and old writes', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Integration database required');
    const schema = `resource_projection_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const app = Fastify();
    const scope = { tenantId: 'resource-tenant', workspaceId: 'default' };
    const owner: SessionActorRef = { type: 'human', id: 'owner', authorityCeiling: scope };
    const sessionId = 'resource-session';
    try {
      await migrateTestSchema(pool, schema);
      const store = pgSessionStore(pool);
      await store.createSession({
        ...scope,
        sessionId,
        ownerType: 'human',
        ownerId: owner.id,
        title: 'Resources',
        now: new Date()
      });
      await store.addMembership({
        tenantId: scope.tenantId,
        sessionId,
        principalType: 'human',
        principalId: 'reader',
        role: 'viewer',
        historyGrant: true,
        now: new Date()
      });
      const resources = () =>
        new SessionResources({
          store: pgSessionStore(pool),
          resources: new SqlSessionResourceStore(postgresEngine(pool, { detached: true })),
          authority: new SessionResourceAuthority({
            documents: new SqlDocumentRevisionSource(postgresEngine(pool, { detached: true })),
            artifacts: null
          })
        });
      async function documentVersion(version: number) {
        const content = Buffer.from(`# Human document ${version}`);
        const digest = createHash('sha256').update(content).digest('hex');
        await pool.query(
          `INSERT INTO document_revisions
          (tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name)
          VALUES ($1,$2,'report',$3,$4,$5,'markdown','human-report.md')`,
          [scope.tenantId, owner.id, version, content, digest]
        );
        return `sha256:${digest}`;
      }
      await documentVersion(1);
      const linked = await resources().link(scope, owner, sessionId, {
        relation: 'artifact_delivery',
        resourceId: 'document:report',
        versionRef: 'v1',
        sourceRef: 'human-original',
        audience: 'members',
        sourceInputSeq: 1
      });
      expect(linked.outcome).toBe('linked');
      const v2Digest = await documentVersion(2);
      const commit = {
        resourceId: 'document:report',
        previousVersionRef: 'v1',
        versionRef: 'v2',
        digest: v2Digest,
        actor: owner,
        receiptRef: 'document-revision:report@v2'
      };
      await expect(
        resources().projectCommittedVersion(scope, sessionId, {
          ...commit,
          digest: `sha256:${'0'.repeat(64)}`
        })
      ).rejects.toThrow('committed_version_not_authorized');
      await expect(
        resources().projectCommittedVersion(scope, sessionId, {
          ...commit,
          actor: { type: 'human', id: 'foreign' }
        })
      ).rejects.toThrow('committed_version_not_authorized');
      expect(
        await new SqlSessionResourceStore(postgresEngine(pool, { detached: true })).listLinks(
          scope,
          sessionId
        )
      ).toHaveLength(1);

      // Fresh services repair from committed Document rows, independent of a
      // legacy outer run, a model call, or the process that saved the revision.
      expect(await reconcileSessionDocumentVersions({ pool, resources: resources() })).toBe(1);
      expect(await reconcileSessionDocumentVersions({ pool, resources: resources() })).toBe(0);
      const afterRestart = await resources().list(scope, owner, sessionId);
      expect(afterRestart).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            versionRef: 'v1',
            sourceRef: 'human-original',
            resourceId: 'document:report'
          }),
          expect.objectContaining({
            versionRef: 'v2',
            resourceId: 'document:report',
            audience: 'members',
            sourceInputSeq: 1
          })
        ])
      );
      expect(afterRestart).toHaveLength(2);
      const events = (await store.listEvents(scope, sessionId, { afterSeq: -1 })).events;
      expect(events.filter((event) => event.type === 'artifact.available')).toHaveLength(2);
      expect(new Set(events.map((event) => event.eventId)).size).toBe(events.length);
      expect(
        await resources().list(scope, { type: 'human', id: 'foreign' }, sessionId)
      ).toMatchObject({ outcome: 'refused', code: 'permission_denied' });
      await store.removeMembership(scope, sessionId, 'human', 'reader', new Date());
      expect(
        await resources().list(scope, { type: 'human', id: 'reader' }, sessionId)
      ).toMatchObject({ outcome: 'refused', code: 'permission_denied' });

      const save = vi.fn(),
        reconcile = vi.fn();
      app.decorateRequest('sessionPrincipal', null);
      app.addHook('onRequest', async (request) => {
        request.sessionPrincipal = { user: { id: owner.id, tenantId: scope.tenantId } } as never;
      });
      registerCollaborationResourceRoutes(
        app,
        { save } as unknown as CollaborationResourceService,
        { reconcile } as unknown as CollaborationResourceProjection
      );
      for (const prefix of ['/api/v1', '/api/self/v1']) {
        for (const suffix of ['', '/reconcile']) {
          const response = await app.inject({
            method: 'POST',
            url: `${prefix}/collaboration-resources${suffix}`,
            payload: { collaborationId: 'historical', runIds: ['historical-run'] }
          });
          expect(response.statusCode).toBe(410);
          expect(response.json().error.code).toBe('use_session_resources');
        }
      }
      expect(save).not.toHaveBeenCalled();
      expect(reconcile).not.toHaveBeenCalled();
      expect(
        (await pool.query("SELECT to_regclass('collaboration_resources') AS retired")).rows[0]
          .retired
      ).toBeNull();
    } finally {
      await app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
});

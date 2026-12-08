import { testDocumentContent } from './helpers/document-content.js';
import { dropTestSchema } from './helpers/bounded-test-database.js';
import { compatPrincipal } from './helpers/compat-principal.js';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlDocumentStore, documentDigest } from '@keeco/document';
import {
  DocumentCollaboration,
  registerDocumentCollaborationRoutes
} from '../apps/api/src/document-collaboration.js';

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;

describePg('durable document review notes', () => {
  it('restores notes and submitted snapshots, protects ownership, and rejects stale-tab overwrites', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('test database missing');
    const schema = `document_collab_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      request.sessionPrincipal = compatPrincipal(
        'tenant',
        String(request.headers['x-test-user'] || 'owner')
      );
    });
    const actor = { tenantId: 'tenant', userId: 'owner' };
    try {
      await pool.query(`CREATE SCHEMA "${schema}"`);
      await pool.query(await readFile('migrations/0026_document_authority.sql', 'utf8'));
      await pool.query(await readFile('migrations/0337_document_content_references.sql', 'utf8'));
      await pool.query(await readFile('migrations/0890_document_content_bytes.sql', 'utf8'));
      await pool.query(await readFile('migrations/0187_document_collaboration.sql', 'utf8'));
      const documents = new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool));
      const content = Buffer.from('body');
      const digest = documentDigest(content);
      await documents.commitBatch(actor, 'document', {
        expectedVersion: 0,
        revision: {
          id: 'document',
          version: 1,
          digest,
          content,
          format: 'docx',
          sourceName: '报告.docx'
        },
        proposals: [],
        receipt: { key: 'create', digest, response: {} }
      });
      const store = new DocumentCollaboration(postgresEngine(pool), documents);
      registerDocumentCollaborationRoutes(app, {
        store,
        resolveActor: (request) => ({
          ...actor,
          userId: String(request.headers['x-test-user'] || actor.userId)
        })
      });
      const selection = {
        documentId: 'document',
        version: 1,
        digest,
        format: 'docx',
        name: '报告.docx',
        label: '第一段',
        blockId: 'p1'
      };
      const annotation = {
        id: 'note',
        selection,
        text: '请缩短第一段',
        status: 'open',
        createdAt: '2026-10-03T00:00:00.000Z',
        updatedAt: '2026-10-03T00:00:00.000Z'
      };
      const state = {
        annotations: [annotation],
        submitted: [{ id: annotation.id, selection, updatedAt: annotation.updatedAt }]
      };
      const url = '/api/v1/documents/document/collaboration';
      expect((await app.inject({ url })).json()).toEqual({
        revision: 0,
        state: { annotations: [], submitted: [] }
      });
      const ranges = [0, 1, 2].map((index) => ({
        ...selection,
        blockId: `p${index + 1}`,
        startCharacter: index ? 0 : 2,
        endCharacter: 5
      }));
      const prepare = (payload: unknown, user = 'owner') =>
        app.inject({
          url: `${url}/annotation-drafts`,
          method: 'POST',
          payload: payload as Record<string, unknown>,
          headers: { 'x-test-user': user }
        });
      const draft = { selection: ranges[0], selections: ranges, text: '统一精简三段' };
      const prepared = await prepare(draft);
      expect(prepared.statusCode).toBe(200);
      expect(prepared.json().id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
      );
      expect(prepared.json()).toMatchObject(draft);
      expect((await prepare(draft, 'other')).statusCode).toBe(404);
      expect(
        (await prepare({ ...draft, selection: { ...ranges[0], version: 2 } })).statusCode
      ).toBe(409);
      expect(
        (
          await prepare({
            ...draft,
            selections: [ranges[0], { ...ranges[1], documentId: 'other' }]
          })
        ).statusCode
      ).toBe(400);
      expect((await prepare({ ...draft, selections: [ranges[0], ranges[0]] })).statusCode).toBe(
        400
      );
      expect((await prepare({ ...draft, id: 'client-generated-id' })).statusCode).toBe(400);
      const groupState = {
        annotations: [prepared.json()],
        submitted: [
          {
            id: prepared.json().id,
            selection: ranges[0],
            selections: ranges,
            remainingSelections: ranges.slice(1),
            updatedAt: prepared.json().updatedAt
          }
        ]
      };
      expect(
        (
          await app.inject({
            url,
            method: 'PATCH',
            payload: { expectedRevision: 0, state: groupState }
          })
        ).json()
      ).toEqual({ revision: 1 });
      expect((await app.inject({ url })).json()).toEqual({ revision: 1, state: groupState });
      // Reset only this isolated fixture so the original CAS checks also cover legacy notes.
      await pool.query('DELETE FROM document_collaboration_states');
      const write = (expectedRevision: number, nextState = state) =>
        app.inject({ url, method: 'PATCH', payload: { expectedRevision, state: nextState } });
      expect((await write(0)).json()).toEqual({ revision: 1 });
      expect((await app.inject({ url })).json()).toEqual({ revision: 1, state });
      expect((await write(0)).statusCode).toBe(409);
      const updated = { ...state, annotations: [{ ...annotation, text: '第二个窗口的意见' }] };
      expect((await write(1, updated)).json()).toEqual({ revision: 2 });
      expect((await write(1)).statusCode).toBe(409);
      expect((await app.inject({ url })).json()).toEqual({ revision: 2, state: updated });
      expect((await app.inject({ url, headers: { 'x-test-user': 'other' } })).statusCode).toBe(404);
      expect(
        (
          await app.inject({
            url,
            method: 'PATCH',
            headers: { 'x-test-user': 'other' },
            payload: { expectedRevision: 2, state }
          })
        ).statusCode
      ).toBe(404);
      expect(
        (
          await write(2, {
            ...state,
            annotations: [{ ...annotation, selection: { ...selection, documentId: 'other' } }]
          })
        ).statusCode
      ).toBe(400);
    } finally {
      await app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
});

import { SqlDocumentStore, documentDigest } from '@keeco/document';
import { testDocumentContent } from './helpers/document-content.js';
import Fastify from 'fastify';
import { existsSync } from 'node:fs';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { registerWorkspaceSearchRoutes } from '../apps/api/src/workspace-search.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

function appFor(actor: { tenantId: string; userId: string } | null, query = vi.fn()) {
  const app = Fastify({ logger: false });
  registerWorkspaceSearchRoutes(app, {
    pool: { query } as unknown as Pool,
    resolveActor: () => actor
  });
  return { app, query };
}

describe('workspace search', () => {
  it('uses current owned project context for session results without exposing another owner’s project', async () => {
    const { app, query } = appFor(
      { tenantId: 'tenant-a', userId: 'user-a' },
      vi.fn().mockResolvedValue({ rows: [] })
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '产品发布', category: 'sessions' }
      });
      expect(response.statusCode).toBe(200);
      const sql = query.mock.calls[0]?.[0];
      expect(sql).toContain('ps.session_id=s.id AND ps.tenant_id=s.tenant_id');
      expect(sql).toContain('p.tenant_id=s.tenant_id AND p.owner_user_id=$2');
      expect(sql).toContain("member.status='active'");
      expect(sql).toContain("strpos(lower(COALESCE(p.name,'')), $3)>0");
    } finally {
      await app.close();
    }
  });
  it('requires an actor and validates the query before touching storage', async () => {
    const { app, query } = appFor(null);
    const unauthorized = await app.inject({
      method: 'POST',
      url: '/api/v1/search/query',
      payload: { query: '计划' }
    });
    expect(unauthorized.statusCode).toBe(401);
    expect(query).not.toHaveBeenCalled();
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v1/search/query',
      payload: { query: 'x'.repeat(121) }
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
  });

  it('passes the session actor to bounded source queries and returns a usable result', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [
        {
          id: 'matter-1',
          kind: 'matter',
          title: '产品计划',
          excerpt: '检查上线节点',
          location: '事项与任务',
          updated_at: new Date('2026-09-26T09:00:00.000Z'),
          matched_field: 'title'
        }
      ]
    });
    const { app } = appFor({ tenantId: 'tenant-a', userId: 'user-b' }, query);
    const result = await app.inject({
      method: 'POST',
      url: '/api/v1/search/query',
      payload: { query: '计划', category: 'matters' }
    });
    expect(result.statusCode).toBe(200);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]).toEqual(['tenant-a', 'user-b', '计划', 21, 0]);
    expect(query.mock.calls[0]?.[0]).toContain("mm.status='active'");
    expect(result.json().items).toEqual([
      {
        id: 'matter-1',
        kind: 'matter',
        category: 'matters',
        title: '产品计划',
        excerpt: '检查上线节点',
        location: '事项与任务',
        href: '/matter?matterId=matter-1',
        updatedAt: '2026-09-26T09:00:00.000Z',
        matchedField: 'title'
      }
    ]);
    await app.close();
  });

  it('marks a failed source without claiming there were no matches elsewhere', async () => {
    const query = vi.fn((sql: string) =>
      sql.includes('FROM matters m')
        ? Promise.reject(new Error('database temporarily unavailable'))
        : Promise.resolve({ rows: [] })
    );
    const { app } = appFor({ tenantId: 'tenant-a', userId: 'user-b' }, query);
    const result = await app.inject({
      method: 'POST',
      url: '/api/v1/search/query',
      payload: { query: '计划' }
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().unavailable).toContain('matters');
    await app.close();
  });

  it('opens a file in its owning folder', async () => {
    const query = vi.fn((sql: string) =>
      sql.includes('to_regclass')
        ? Promise.resolve({ rows: [{ ready: true }] })
        : sql.includes('SELECT content,content_ref,content_digest FROM (')
          ? Promise.resolve({
              rows: [
                {
                  content: Buffer.from('项目目标'),
                  content_ref: null,
                  content_digest: documentDigest(Buffer.from('项目目标'))
                }
              ]
            })
          : Promise.resolve({
              rows: [
                {
                  id: 'document-1',
                  kind: 'document',
                  title: '项目说明.md',
                  excerpt: '项目目标',
                  location: '会话产物',
                  updated_at: new Date('2026-09-26T09:00:00.000Z'),
                  matched_field: 'content',
                  parent_id: 'folder-1'
                }
              ]
            })
    );
    const { app } = appFor({ tenantId: 'tenant-a', userId: 'user-b' }, query);
    const result = await app.inject({
      method: 'POST',
      url: '/api/v1/search/query',
      payload: { query: '项目', category: 'files' }
    });
    expect(result.json().items[0].href).toBe(
      '/files?folderId=folder-1&fileKind=document&fileId=document-1'
    );
    await app.close();
  });
});

const databaseConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';

const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('workspace search SQL (PostgreSQL)', () => {
  it('queries sources and keeps owned document results within the actor scope', async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `workspace_search_test_${Date.now()}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const app = Fastify({ logger: false });
    try {
      await migrateTestSchema(pool, schema);
      let actor = { tenantId: 'tenant-a', userId: 'user-a' };
      registerWorkspaceSearchRoutes(app, {
        pool,
        contentStore: testDocumentContent(pool),
        resolveActor: () => actor
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '绝不会出现的检索词' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ items: [], unavailable: ['capabilities'], hasMore: false });
      await pool.query(
        `INSERT INTO skills(id,tenant_id,key,name,description,i18n,created_by)
         VALUES ('search-skill','tenant-a','search-skill','"搜索技能"','"原描述"',
           '{"defaultLocale":"zh-CN","translations":{"en":{"name":"Searchable skill","description":"English description"}}}', 'user-a')`
      );
      for (const [language, query, description] of [
        ['en', 'Searchable skill', 'English description'],
        ['zh', '搜索技能', '原描述']
      ]) {
        const result = await app.inject({
          method: 'POST',
          url: '/api/v1/search/query',
          payload: { category: 'capabilities', language, query }
        });
        expect(result.json()).toMatchObject({
          items: [{ id: 'search-skill', title: query, excerpt: description }],
          unavailable: ['capabilities']
        });
      }
      await pool.query(
        `INSERT INTO document_revisions
          (tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name)
         VALUES ($1,$2,$3,1,$4,$5,'md','项目计划.md')`,
        [
          'tenant-a',
          'user-a',
          'doc-one',
          Buffer.from('项目目标和进度'),
          documentDigest(Buffer.from('项目目标和进度'))
        ]
      );
      const owned = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '项目', category: 'files' }
      });
      expect(owned.json().items).toMatchObject([
        { id: 'doc-one', title: '项目计划.md', category: 'files' }
      ]);
      const bytes = Buffer.from('外置搜索独有内容');
      const digest = documentDigest(bytes);
      await new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool)).commitBatch(
        actor,
        'external-document',
        {
          expectedVersion: 0,
          revision: {
            id: 'external-document',
            version: 1,
            content: bytes,
            digest,
            format: 'text',
            sourceName: 'index-only.txt'
          },
          proposals: [],
          receipt: { key: 'create', digest, response: {} }
        }
      );
      const external = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '搜索独有', category: 'files' }
      });
      expect(external.json().items).toMatchObject([
        { id: 'external-document', matchedField: 'content', excerpt: bytes.toString() }
      ]);
      actor = { tenantId: 'tenant-a', userId: 'user-b' };
      const otherUser = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '项目', category: 'files' }
      });
      expect(otherUser.json().items).toEqual([]);
      actor = { tenantId: 'tenant-b', userId: 'user-a' };
      const otherTenant = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '项目', category: 'files' }
      });
      expect(otherTenant.json().items).toEqual([]);
    } finally {
      await app.close();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
});

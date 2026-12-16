import { SqlDocumentStore, documentDigest } from '@keeco/document';
import { testDocumentContent } from './helpers/document-content.js';
import Fastify from 'fastify';
import { existsSync } from 'node:fs';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { pgProjects } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { allowedSessionApplication } from './helpers/session-application.js';
import { registerWorkspaceSearchRoutes } from '../apps/api/src/workspace-search.js';
import {
  dropTestSchema,
  migrateTestSchema,
  queryText,
  testDatabaseConfigPath as databaseConfig
} from './helpers/bounded-test-database.js';

type Policy = NonNullable<
  Parameters<typeof registerWorkspaceSearchRoutes>[1]['workspace']
>['policy'];
const allowed: Policy = {
  forSession: () => allowedSessionApplication,
  withResourceAccess: (_proof, _actor, _domain, _required, read) => read()
};

function appFor(
  actor: { tenantId: string; userId: string } | null,
  query = vi.fn(),
  policy: Policy = allowed
) {
  const app = Fastify({ logger: false });
  const pool = { query } as unknown as Pool;
  registerWorkspaceSearchRoutes(app, {
    pool,
    workspace: { projects: pgProjects(pool), workspaceId: 'workspace', policy },
    resolveActor: () => actor
  });
  return { app, query };
}

describe('workspace search', () => {
  it('uses current owned project context for session results without exposing another owner’s project', async () => {
    const { app, query } = appFor(
      { tenantId: 'tenant-a', userId: 'user-a' },
      vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ id: 'account-a' }] })
        .mockResolvedValue({ rows: [] })
    );
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '产品发布', category: 'sessions' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().unavailable).toEqual([]);
      const sql = queryText(query.mock.calls[1]?.[0]);
      expect(sql).toContain('ps.session_id=s.id AND ps.tenant_id=s.tenant_id');
      expect(sql).toContain('p.tenant_id=s.tenant_id AND p.owner_user_id=m.principal_id');
      expect(sql).toContain('p.owner_account_id=$2');
      expect(query.mock.calls[1]?.[1]).toEqual([
        'user-a',
        'account-a',
        'tenant-a',
        'workspace',
        100
      ]);
      expect(sql).toContain("m.status='active'");
      expect(sql).toContain("p.lifecycle<>'deleted'");
    } finally {
      await app.close();
    }
  });
  it('checks each server-resolved membership and falls back to session-only search before reading project names', async () => {
    const member = { tenantId: 'team', userId: 'reader' };
    const denied = { tenantId: 'other', userId: 'removed' };
    const checked: string[] = [];
    const { app, query } = appFor(
      { tenantId: 'home', userId: 'owner' },
      vi.fn().mockResolvedValue({
        rows: [
          {
            id: 'meeting',
            title: '例会',
            updated_at: '2026-01-01T00:00:00.000Z',
            role: 'viewer',
            history_grant: 1,
            policy_revision: 1,
            next_input_seq: 1
          }
        ]
      }),
      {
        forSession: () => ({
          async withPermissions(actor, required, read) {
            checked.push([actor.tenantId, actor.userId, ...required].join('/'));
            if (actor.userId !== member.userId) throw new Error('session_denied');
            return read();
          }
        }),
        async withResourceAccess(_proof, actor, domain, required) {
          checked.push([actor.tenantId, actor.userId, domain, ...required].join('/'));
          throw new Error('projects_denied');
        }
      }
    );
    app.addHook('preHandler', async (request) => {
      request.resourceActors = [member, denied];
    });
    try {
      const search = (category: string) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/search/query',
          payload: { category }
        });
      expect((await search('sessions')).json()).toMatchObject({
        items: [{ id: 'meeting', title: '例会', location: '' }],
        unavailable: ['sessions']
      });
      expect(checked).toEqual(
        expect.arrayContaining([
          'team/reader/sessions.read',
          'other/removed/sessions.read',
          'team/reader/projects/projects.read'
        ])
      );
      expect((await search('projects')).json()).toMatchObject({
        items: [],
        unavailable: ['projects']
      });
      expect(checked).toContain('other/removed/projects/projects.read');
      expect(query).toHaveBeenCalled();
      for (const [statement, params] of query.mock.calls) {
        expect(queryText(statement)).not.toContain('projects');
        expect(params.slice(0, 3)).toEqual(['reader', 'team', 'workspace']);
      }
    } finally {
      await app.close();
    }
  });

  it.each(['sessions', 'projects'])(
    'withholds session results when %s access ends during a read',
    async (domain) => {
      let started = false;
      const { app } = appFor(
        { tenantId: 'team', userId: 'reader' },
        vi.fn(async () => {
          started = true;
          return {
            rows: [
              {
                id: 'meeting',
                title: '例会',
                updated_at: '2026-01-01T00:00:00.000Z',
                role: 'owner',
                history_grant: 1,
                policy_revision: 1,
                next_input_seq: 1
              }
            ]
          };
        }),
        {
          forSession: () => ({
            async withPermissions(_actor, _required, read) {
              if (domain === 'sessions' && started) throw new Error('session_revoked');
              return read();
            }
          }),
          async withResourceAccess(_proof, _actor, _domain, _required, read) {
            const rows = await read();
            if (domain === 'projects') throw new Error('projects_revoked');
            return rows;
          }
        }
      );
      try {
        const result = await app.inject({
          method: 'POST',
          url: '/api/v1/search/query',
          payload: { category: 'sessions' }
        });
        expect(started).toBe(true);
        expect(result.json()).toMatchObject({ items: [], unavailable: ['sessions'] });
      } finally {
        await app.close();
      }
    }
  );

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
      queryText(sql).includes('FROM matters m')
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

const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('workspace search SQL (PostgreSQL)', () => {
  it('queries sources and keeps owned document results within the actor scope', async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `workspace_search_test_${Date.now()}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    const app = Fastify({ logger: false });
    const accounts = new AccountIdentityService(pool, {
      sessionTtlMs: 60000,
      rememberMeTtlMs: 60000,
      throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60000 })
    });
    try {
      await migrateTestSchema(pool, schema);
      const registered = await accounts.register({
        email: 'workspace-search@example.test',
        password: 'Verify-Workspace-Search-2026',
        ip: null,
        userAgent: null
      });
      const owner = await pool.query<{ owner_user_id: string }>(
        'SELECT owner_user_id FROM identity_accounts WHERE id=$1',
        [registered.login.principal.authentication.accountId]
      );
      const tenantId = registered.tenantId;
      const userId = owner.rows[0]!.owner_user_id;
      let actor = { tenantId, userId };
      const projects = pgProjects(pool);
      registerWorkspaceSearchRoutes(app, {
        pool,
        workspace: { projects, workspaceId: 'workspace', policy: allowed },
        contentStore: testDocumentContent(pool),
        resolveActor: () => actor
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '绝不会出现的检索词' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        items: [],
        unavailable: ['capabilities'],
        hasMore: false,
        categories: [
          'sessions',
          'projects',
          'files',
          'knowledge',
          'matters',
          'memory',
          'capabilities',
          'other'
        ]
      });
      const project = await projects.create(actor, {
        name: '季度发布',
        description: '检索项目描述',
        commandKey: newEntityId()
      });
      const projectResult = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { category: 'projects', query: '检索项目描述' }
      });
      expect(projectResult.json()).toMatchObject({
        items: [
          {
            id: project.id,
            title: '季度发布',
            excerpt: '检索项目描述',
            matchedField: 'content',
            href: '/projects?project=' + project.id
          }
        ],
        unavailable: []
      });
      await pool.query(
        `INSERT INTO skills(id,tenant_id,key,name,description,i18n,created_by)
         VALUES ('search-skill',$1,'search-skill','"搜索技能"','"原描述"',
           '{"defaultLocale":"zh-CN","translations":{"en":{"name":"Searchable skill","description":"English description"}}}', $2)`,
        [tenantId, userId]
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
          tenantId,
          userId,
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
      actor = { tenantId, userId: newEntityId() };
      const otherUser = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '项目', category: 'files' }
      });
      expect(otherUser.json().items).toEqual([]);
      actor = { tenantId: newEntityId(), userId };
      const otherTenant = await app.inject({
        method: 'POST',
        url: '/api/v1/search/query',
        payload: { query: '项目', category: 'files' }
      });
      expect(otherTenant.json().items).toEqual([]);
    } finally {
      await app.close();
      await accounts.close();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
});

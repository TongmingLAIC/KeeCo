import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';
import { agentResearchSchema, researchAllows } from '@keeco/contracts';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { ResearchTools, renderResearchReport, researchReportSchema } from '@keeco/plugins/research';
import { registerReportRoutes } from '../apps/api/src/reports.js';
import { registerArtifactRoutes } from '../apps/api/src/artifacts.js';
import { SafeWebTransport } from '@keeco/websearch';
import { fixture } from './fixtures/websearch/server.js';
import { pageMetadata } from '../packages/websearch/src/page-metadata.js';
import { savedExecutionReports } from '../apps/api/src/native-agent-executions.js';
import type { CallRecord } from '@keeco/agent-runtime';

it('exposes report links only from saved execution receipts, not model prose or failed calls', () => {
  const call = {
    kind: 'tool',
    capabilityId: 'report.html',
    status: 'succeeded',
    result: {
      saved: true,
      artifactId: '01a12aeb-24bb-714e-bd14-44d8b520e74a',
      title: '实际报告',
      previewUrl: 'https://untrusted.example'
    }
  } as unknown as CallRecord;
  expect(savedExecutionReports([call])).toEqual([
    {
      artifactId: call.result!.artifactId,
      title: '实际报告',
      previewUrl: `/api/v1/reports/${call.result!.artifactId}/preview`,
      downloadUrl: `/api/v1/reports/${call.result!.artifactId}/download`
    }
  ]);
  expect(
    savedExecutionReports([
      { ...call, status: 'failed' },
      { ...call, kind: 'model' },
      { ...call, capabilityId: 'unrelated' }
    ])
  ).toEqual([]);
});

const policy = {
  sources: [{ url: 'https://example.org/research/', scope: 'prefix' as const }],
  htmlReports: true
};
const report = researchReportSchema.parse({
  title: 'Agent <script>alert(1)</script>',
  date: '2026-10-11',
  scope: '指定来源',
  summary: '只有已获取证据',
  judgments: [
    {
      title: '工具执行边界',
      conclusion: '产品应保留权限校验',
      basis: 'analysis',
      uncertainty: '未做独立基准测试',
      detail: '应继续验证复杂工具链下的适用边界。',
      evidence: [{ title: '原文', url: 'https://example.org/research/agent#methods' }]
    }
  ],
  sections: [{ title: '论文', collapsed: true, items: [] }],
  limitations: ['仅限指定来源']
});
describe('published research and HTML delivery', () => {
  it('bounds model evidence separately from HTML download and preserves partial coverage', async () => {
    const web = {
      fetch: vi.fn().mockResolvedValue({
        result: {
          url: 'https://example.org/research/agent',
          statusCode: 200,
          contentType: 'text/plain',
          body: 'evidence '.repeat(12_000),
          truncated: false
        }
      })
    };
    const tools = new ResearchTools({ artifacts: null, web: () => web, workspaceId: 'workspace' });
    const result = await tools.invoke(
      policy,
      { tenantId: 'tenant', userId: 'owner' },
      'research.fetch',
      { url: 'https://example.org/research/agent' },
      'read'
    );
    expect(web.fetch.mock.calls[0]?.[1]).toEqual({
      url: 'https://example.org/research/agent',
      maxBytes: 2 * 1024 * 1024
    });
    expect(result).toMatchObject({ ok: true, coverage: 'partial', truncated: true });
    if (!('body' in result) || !('limitation' in result))
      throw new Error('Expected fetched evidence');
    expect(result.body?.length).toBe(80_000);
    expect(result.limitation).toContain('截断');
  });
  it.each([
    { statusCode: 200, body: '', truncated: false, ok: false, coverage: 'empty_body' },
    { statusCode: 200, body: ' \n\t ', truncated: true, ok: false, coverage: 'empty_body' },
    { statusCode: 403, body: 'Access denied', truncated: false, ok: false, coverage: 'http_error' },
    {
      statusCode: 200,
      body: 'Actual source text',
      truncated: false,
      ok: true,
      coverage: 'retrieved_text'
    },
    { statusCode: 200, body: 'Partial source text', truncated: true, ok: true, coverage: 'partial' }
  ])(
    'distinguishes readable source evidence from empty/error responses: $coverage',
    async ({ statusCode, body, truncated, ok, coverage }) => {
      const url = 'https://example.org/research/agent';
      const web = {
        fetch: vi.fn().mockResolvedValue({
          result: {
            url,
            finalUrl: url,
            statusCode,
            body,
            truncated,
            contentType: 'text/plain',
            metadata: null
          }
        })
      };
      const tools = new ResearchTools({
        artifacts: null,
        web: () => web,
        workspaceId: 'workspace'
      });
      const result = await tools.invoke(
        policy,
        { tenantId: 'tenant', userId: 'owner' },
        'research.fetch',
        { url },
        'read'
      );
      expect(result).toMatchObject({ ok, coverage, body, statusCode });
      if (!ok) {
        if (!('limitation' in result)) throw new Error('Expected retrieval limitation');
        expect(result.limitation).toBeTruthy();
      }
    }
  );
  it('matches exact origins and directory boundaries without expanding page consent', () => {
    expect(
      agentResearchSchema.safeParse({
        sources: [{ url: 'not a URL', scope: 'page' }],
        htmlReports: false
      }).success
    ).toBe(false);
    expect(researchAllows(policy.sources, 'https://example.org/research/agent?q=tool')).toBe(true);
    for (const url of [
      'https://evil.example.org/research/a',
      'https://example.org/researcher/a',
      'http://example.org/research/a',
      'https://example.org/research/%2e%2e/private',
      'https://example.org/research/%252fprivate',
      'https://user@example.org/research/a'
    ])
      expect(researchAllows(policy.sources, url)).toBe(false);
    expect(
      researchAllows(
        [{ url: 'https://example.org/a', scope: 'page' }],
        'https://example.org/a/child'
      )
    ).toBe(false);
    expect(
      agentResearchSchema.safeParse({
        ...policy,
        sources: [{ url: 'https://example.org/research', scope: 'prefix' }]
      }).success
    ).toBe(false);
  });
  it('checks source scope before every redirect, before DNS/socket use', async () => {
    const net = await fixture();
    let resolutions = 0;
    const transport = new SafeWebTransport({
      resolver: {
        resolve: async () => {
          resolutions++;
          return ['127.0.0.1'];
        }
      },
      exceptions: { allow: async () => true }
    });
    try {
      const url = `${net.origin}/redirect?to=${encodeURIComponent('https://outside.example/secret')}`;
      await expect(
        transport.request({
          tenantId: 'tenant',
          url,
          signal: new AbortController().signal,
          policy: async () => ({ internetBlacklist: [], internalWhitelist: ['fixture.test'] }),
          purpose: 'fetch',
          limit: 10000,
          allowTruncation: true,
          redirects: true,
          authorizeUrl: (target) => {
            if (new URL(target).origin !== new URL(net.origin).origin) throw Error('source_scope');
          }
        })
      ).rejects.toThrow('source_scope');
      expect(resolutions).toBe(1);
      expect(net.seen.length).toBe(1);
    } finally {
      await transport.close();
      await net.close();
    }
  });
  it('preserves source metadata and discovers links without declaring full-text reading', () => {
    expect(
      pageMetadata(
        '<title>Paper &amp; evidence</title><meta content="Alice" name="citation_author"><meta name="citation_publication_date" content="2026-10-01"><a href="../a">Read</a>',
        'https://example.org/research/'
      )
    ).toMatchObject({
      title: 'Paper & evidence',
      authors: ['Alice'],
      publishedAt: '2026-10-01',
      links: [{ url: 'https://example.org/a', title: 'Read' }]
    });
  });
  it('saves real HTML, refuses unread citations, is replay-safe, and guards preview/download and generic artifact routes', async () => {
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const web = { fetch: vi.fn() };
    const tools = new ResearchTools({ artifacts, web: () => web, workspaceId: 'workspace' });
    const actor = { tenantId: 'tenant', userId: 'owner' };
    await expect(
      tools.invoke(policy, actor, 'research.fetch', { url: 'https://elsewhere.org/' }, 'bad')
    ).rejects.toThrow();
    expect(web.fetch).not.toHaveBeenCalled();
    await expect(tools.invoke(policy, actor, 'report.html', report, 'report')).rejects.toThrow(
      'report_source_not_read'
    );
    const saved = await tools.invoke(policy, actor, 'report.html', report, 'report', undefined, [
      'https://example.org/research/agent'
    ]);
    const repeated = await tools.invoke(policy, actor, 'report.html', report, 'report', undefined, [
      'https://example.org/research/agent'
    ]);
    expect(saved).toMatchObject({ saved: true });
    expect(repeated).toMatchObject({ artifactId: saved.artifactId, replayed: true });
    const app = Fastify();
    let user = 'owner';
    const resolveActor = () => ({ tenantId: 'tenant', userId: user });
    registerReportRoutes(app, { service: artifacts, resolveActor });
    registerArtifactRoutes(app, { service: artifacts, resolveActor });
    try {
      const opened = await app.inject({ url: String(saved.previewUrl) });
      expect(opened.statusCode).toBe(200);
      expect(opened.headers['content-security-policy']).toContain('sandbox');
      expect(opened.body).toContain('<details>');
      expect(opened.body).toContain('&lt;script&gt;');
      expect(opened.body).not.toContain('<script>');
      expect(
        (await app.inject({ url: String(saved.downloadUrl) })).headers['content-disposition']
      ).toContain('attachment;');
      user = 'other';
      for (const url of [
        saved.previewUrl,
        saved.downloadUrl,
        `/api/v1/artifacts/${saved.artifactId}`,
        `/api/v1/artifacts/${saved.artifactId}/content`
      ])
        expect((await app.inject({ url: String(url) })).statusCode).toBe(404);
      expect((await app.inject({ url: '/api/v1/artifacts' })).json()).toEqual({ data: [] });
    } finally {
      await app.close();
    }
  });
  it('renders no executable HTML from model-controlled text', () => {
    const html = renderResearchReport(report);
    expect(html).toContain('name="viewport"');
    expect(html).toContain('focus-visible');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('论文 · 0 项');
    expect(
      researchReportSchema.safeParse({
        ...report,
        judgments: [{ ...report.judgments[0], evidence: [] }]
      }).success
    ).toBe(false);
  });
});

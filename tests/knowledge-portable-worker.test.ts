import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';

it('keeps an independent empty input contract for listing subscription plans', async () => {
  const root = new URL('../packages/plugins/src/modules/knowledge-subscription/', import.meta.url);
  const manifest = parse(await readFile(new URL('keeco.yaml', root), 'utf8'));
  const schemas = JSON.parse(await readFile(new URL('schemas/operations.json', root), 'utf8'));
  expect(manifest.spec.operations['knowledge.plans.list'].input.$ref).toBe(
    'schemas/operations.json#/$defs/knowledge.plans.list'
  );
  expect(schemas.$defs['knowledge.plans.list']).toEqual({
    type: 'object',
    additionalProperties: false,
    properties: {},
    required: []
  });
});

it('pins the custom-source worker in native crawler registrations', async () => {
  const crawlerRoot = await mkdtemp(join(tmpdir(), 'keeco-knowledge-crawler-'));
  try {
    const sourceWorker = new URL(
      '../packages/plugins/src/modules/knowledge-subscription/python/knowledge_subscription/source_worker.py',
      import.meta.url
    );
    const { knowledgeRegistration } = await import(
      new URL('../integrations/knowledge-subscription/engine/registration.mjs', import.meta.url)
        .href
    );
    const registration = await knowledgeRegistration({
      python: process.execPath,
      crawlerRoot,
      networkHosts: []
    });
    const expected = createHash('sha256')
      .update(await readFile(sourceWorker))
      .digest('hex');
    expect(registration.configuration.sourceWorkerSha256).toBe(expected);
  } finally {
    await rm(crawlerRoot, { recursive: true, force: true });
  }
});

it('runs the shipped crawler over the host protocol without a system Python or operator files', async () => {
  const adapter = new URL(
    '../packages/plugins/src/modules/knowledge-subscription/engine/host-adapter.mjs',
    import.meta.url
  );
  const { createPluginEngine } = await import(adapter.href);
  const engine = await createPluginEngine({
    configuration: { bundledInterpreter: import.meta.resolve('pyodide') }
  });
  const url = 'https://www.qbitai.com/2026/01/123.html';
  const article =
    '<meta property="article:published_time" content="' +
    new Date(Date.now() - 60_000).toISOString() +
    '"><h1>测试文章</h1><div class="article"><p>' +
    '一段供采集协议验证使用的正文。'.repeat(15) +
    '</p></div>';
  const accessed: string[] = [];
  const artifacts = new Map<string, string>();
  let modelCalls = 0;
  const result = await engine.call({
    toolName: 'knowledge.brief',
    arguments: { request: '生成简报', sources: ['量子位'] },
    runId: newEntityId(),
    signal: AbortSignal.timeout(20000),
    assertCurrent: async () => {},
    host: {
      async call(operation: string, input: Record<string, string>) {
        switch (operation) {
          case 'capabilities':
            return ['model.chat', 'network.request', 'artifacts.write'];
          case 'model.chat':
            modelCalls++;
            expect(input.tools).toBeUndefined();
            expect(input.tool_choice).toBeUndefined();
            return {
              content: JSON.stringify({
                title: '协议验证简报',
                items: [{ title: '测试文章', text: '测试摘要', sources: ['S1'] }]
              })
            };
          case 'network.request': {
            accessed.push(input.url!);
            const robots = input.url === 'https://www.qbitai.com/robots.txt';
            const listing = input.url === 'https://www.qbitai.com/';
            if (!robots && !listing && input.url !== url) throw Error('Unexpected source');
            return {
              status: 200,
              contentType: robots ? 'text/plain' : 'text/html;charset=utf-8',
              body: Buffer.from(
                robots
                  ? 'User-agent: *\nAllow: /'
                  : listing
                    ? `<a href="${url}">测试文章</a>`
                    : article
              ).toString('base64')
            };
          }
          case 'artifacts.write': {
            const id = newEntityId();
            artifacts.set(id, Buffer.from(input.body!, 'base64').toString('utf8'));
            return { id, mime: input.mime };
          }
          case 'artifacts.deliver':
            expect(artifacts.get(input.artifactId!)).toContain(url);
            return {};
          case 'progress.report':
            return {};
          default:
            throw Error('Unexpected operation: ' + operation);
        }
      }
    }
  });
  expect(accessed).toEqual(['https://www.qbitai.com/robots.txt', 'https://www.qbitai.com/', url]);
  expect(modelCalls).toBe(1);
  expect(result.isError).toBe(false);
  expect(result.structuredContent.content).toContain('协议验证简报');
}, 30000);

it('previews RSS, Atom and website sections and collects two distinct feeds on one host', async () => {
  const { previewKnowledgeSource, createPluginEngine } = await import(
    new URL(
      '../packages/plugins/src/modules/knowledge-subscription/engine/host-adapter.mjs',
      import.meta.url
    ).href
  );
  const origin = 'https://news.example.org';
  const a = origin + '/story-a',
    b = origin + '/story-b';
  const pages: Record<string, string> = {
    '/robots.txt': 'User-agent: *\nAllow: /',
    '/a.xml': `<rss><channel><item><title>A</title><link>${a}</link></item></channel></rss>`,
    '/b.xml': `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>B</title><link href="${b}"/></entry></feed>`,
    '/news': `<article><h2><a href="/story-a">A</a></h2></article><a href="https://elsewhere.example.com/x">outside</a>`
  };
  for (const path of ['/story-a', '/story-b'])
    pages[path] =
      '<article><h1>' +
      path +
      '</h1><time datetime="' +
      new Date(Date.now() - 60000).toISOString() +
      '"></time><p>' +
      '文章正文。'.repeat(40) +
      '</p></article>';
  const seen: string[] = [];
  const network = async (_operation: string, { url }: { url: string }) => {
    expect(new URL(url).origin).toBe(origin);
    const path = new URL(url).pathname;
    seen.push(path);
    expect(pages[path]).toBeDefined();
    return {
      status: 200,
      contentType: path.endsWith('.xml')
        ? 'application/xml'
        : path === '/robots.txt'
          ? 'text/plain'
          : 'text/html',
      body: Buffer.from(pages[path]!).toString('base64')
    };
  };
  const interpreter = import.meta.resolve('pyodide');
  for (const [listing, article] of [
    ['/a.xml', a],
    ['/b.xml', b],
    ['/news', a]
  ]) {
    const result = await previewKnowledgeSource({
      listing: origin + listing,
      interpreter,
      signal: AbortSignal.timeout(20000),
      host: { call: network }
    });
    expect(result.articles).toEqual([{ url: article, title: new URL(article!).pathname }]);
  }
  const engine = await createPluginEngine({ configuration: { bundledInterpreter: interpreter } });
  const result = await engine.call({
    toolName: 'knowledge.brief',
    arguments: {
      request: '两份订阅有哪些新文章？',
      sources: ['A', 'B'],
      customSources: [
        { name: 'A', listing: origin + '/a.xml' },
        { name: 'B', listing: origin + '/b.xml' }
      ]
    },
    runId: newEntityId(),
    signal: AbortSignal.timeout(25000),
    assertCurrent: async () => {},
    host: {
      async call(op: string, input: Record<string, string>) {
        if (op === 'capabilities') return ['model.chat', 'network.request', 'artifacts.write'];
        if (op === 'network.request') return network(op, { url: input.url! });
        if (op === 'model.chat')
          return {
            content: JSON.stringify({
              title: '两份订阅',
              items: [{ title: '两篇文章', text: '摘要', sources: ['S1', 'S2'] }]
            })
          };
        if (op === 'artifacts.write') return { id: newEntityId(), mime: input.mime };
        return {};
      }
    }
  });
  expect(
    result.structuredContent.articles.map((article: { source: string }) => article.source)
  ).toEqual(['A', 'B']);
  expect(seen).not.toContain('/x');
}, 60000);

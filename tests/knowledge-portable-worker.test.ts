import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseManifest } from '@keeco/imports/manifest';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import type { LocalPluginAdmission } from '../packages/plugin-platform/src/composition/local-authority-contracts.js';
import type {
  ProducerTool,
  ProducerToolContext
} from '../packages/plugins/src/composition/producer-contracts.js';
import { KnowledgeSubscriptionPlans } from '../packages/plugins/src/modules/knowledge-subscription/host/plans.js';
import {
  KnowledgeSubscriptionHost,
  knowledgeTools
} from '../packages/plugins/src/modules/knowledge-subscription/host/service.js';

it('persists selected image domains globally until they are removed from settings', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'keeco-knowledge-source-hosts-'));
  const database = await SqliteDatabase.open(join(folder, 'plans.db'));
  try {
    const root = new URL(
      '../packages/plugins/src/modules/knowledge-subscription/',
      import.meta.url
    );
    const catalog = await readFile(new URL('engine/catalog.json', root));
    const actor = { ownerId: newEntityId(), tenantId: newEntityId(), userId: newEntityId() };
    await database.migrate('knowledge-subscription-host-settings', 1, [
      {
        sql: `CREATE TABLE knowledge_subscription_host_settings (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      )`
      }
    ]);
    await database.query(
      "INSERT INTO knowledge_subscription_host_settings VALUES('networkHosts','legacy-manual.example.org')"
    );
    await database.migrate('knowledge-subscription-sources', 1, [
      {
        sql: `CREATE TABLE knowledge_subscription_sources (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, listing TEXT NOT NULL,
        UNIQUE(owner_id,name), UNIQUE(owner_id,listing)
      )`
      }
    ]);
    await database.migrate('knowledge-subscription-source-image-hosts', 1, [
      {
        sql: "ALTER TABLE knowledge_subscription_sources ADD COLUMN image_hosts TEXT NOT NULL DEFAULT '[]'"
      }
    ]);
    await database.query('INSERT INTO knowledge_subscription_sources VALUES(?,?,?,?,?)', [
      newEntityId(),
      actor.ownerId,
      '旧来源',
      'https://legacy.example.org/feed',
      '["legacy-image.example.org"]'
    ]);
    const admission: LocalPluginAdmission = {
      resolve: async () =>
        ({}) as NonNullable<Awaited<ReturnType<LocalPluginAdmission['resolve']>>>,
      assert: async () => {},
      withCommit: async (_actor, _binding, task) => task()
    };
    const buildHost = async () => {
      const host = new KnowledgeSubscriptionHost(folder, undefined, database);
      Object.assign(host, { preparedSettings: { configuration: {} } });
      await host['loadOperatorEditableSettings']();
      return host;
    };
    const host = await buildHost();
    const buildDirectory = (settings: KnowledgeSubscriptionHost) =>
      new KnowledgeSubscriptionPlans(
        database,
        { configuration: { crawlerRoot: fileURLToPath(new URL('python/', root)) } },
        admission,
        async (listing) => ({
          listing,
          articles: [{ title: 'Example', url: new URL('/story', listing).href }],
          imageHosts: ['images.example.org', 'other.example.org']
        }),
        () => settings.refreshCdnHosts()
      );
    const directory = buildDirectory(host);
    await directory.initialize();
    expect(host.hostSettingsView().cdnHosts).toEqual([
      { host: 'legacy-image.example.org', sourceName: '旧来源' },
      { host: 'legacy-manual.example.org', sourceName: null }
    ]);
    await host.changeCdnHost({ action: 'remove', host: 'legacy-image.example.org' });
    await host.changeCdnHost({ action: 'remove', host: 'legacy-manual.example.org' });
    const source = { name: '文章来源', listing: 'https://news.example.org/feed' };
    const other = { name: '其他来源', listing: 'https://second.example.org/feed' };
    await directory.preview(actor, { listing: source.listing });
    await expect(
      directory.addSource(actor, { ...source, imageHosts: ['unknown.example.org'] })
    ).rejects.toMatchObject({ statusCode: 409 });
    const grant = { ...source, imageHosts: ['images.example.org'] };
    await expect(
      directory.addSource({ ...actor, ownerId: newEntityId() }, grant)
    ).rejects.toMatchObject({ statusCode: 409 });
    const saved = await directory.addSource(actor, grant);
    expect(saved).toMatchObject(source);
    expect(host.hostSettingsView().cdnHosts).toEqual([
      { host: 'images.example.org', sourceName: source.name }
    ]);
    await host.changeCdnHost({ action: 'add', host: 'manual.example.org' });
    // A rename carries the CDN attribution, so a later removal still finds it.
    const renamed = await directory.updateSource(actor, {
      sourceId: saved.id,
      name: '新文章来源'
    });
    expect(host.hostSettingsView().cdnHosts).toEqual([
      { host: 'images.example.org', sourceName: '新文章来源' },
      { host: 'manual.example.org', sourceName: null }
    ]);
    await directory.updateSource(actor, { sourceId: saved.id, name: source.name });
    expect(renamed.name).toBe('新文章来源');
    await host.applyHostSettings({ ffmpeg: '', ffprobe: '' });
    expect(host.hostSettingsView().cdnHosts).toContainEqual({
      host: 'manual.example.org',
      sourceName: null
    });
    await directory.preview(actor, { listing: other.listing });
    await directory.addSource(actor, other);

    const reloadedHost = await buildHost();
    const reloaded = buildDirectory(reloadedHost);
    await reloaded.initialize();
    let tools: ProducerTool[] = [];
    knowledgeTools(
      {
        configuration: {},
        bundle: {
          supply: { files: [{ path: 'engine/catalog.json', content: catalog }] },
          entries: [],
          platforms: []
        } as unknown as ProducerToolContext['bundle'],
        register(_adapter, definitions) {
          tools = definitions;
          return [];
        }
      },
      () => ['builtin.example.org', ...reloadedHost.networkHosts],
      () => reloaded
    );
    const prepare = tools.find((tool) => tool.id === 'knowledge.brief')!.prepare!;
    const run = {} as Parameters<typeof prepare>[1];
    expect((await prepare({ sources: [source.name] }, run, actor)).networkHosts).toEqual([
      'builtin.example.org',
      'images.example.org',
      'manual.example.org',
      'news.example.org'
    ]);
    expect((await prepare({ sources: [other.name] }, run, actor)).networkHosts).toEqual([
      'builtin.example.org',
      'images.example.org',
      'manual.example.org',
      'second.example.org'
    ]);
    // Removing the source takes the CDN attributed to it with it, while the
    // host added by hand stays on the allowlist.
    await reloaded.removeSource(actor, { sourceId: saved.id });
    expect(reloadedHost.hostSettingsView().cdnHosts).toEqual([
      { host: 'manual.example.org', sourceName: null }
    ]);
    expect((await prepare({ sources: [other.name] }, run, actor)).networkHosts).toEqual([
      'builtin.example.org',
      'manual.example.org',
      'second.example.org'
    ]);
    expect((await buildHost()).networkHosts).toEqual(['manual.example.org']);
  } finally {
    await database.close();
    await rm(folder, { recursive: true, force: true });
  }
});

it('keeps an independent empty input contract for listing subscription plans', async () => {
  const root = new URL('../packages/plugins/src/modules/knowledge-subscription/', import.meta.url);
  const { resources, root: key } = parseManifest(
    await readFile(new URL('keeco.yaml', root), 'utf8')
  );
  const schemas = JSON.parse(await readFile(new URL('schemas/operations.json', root), 'utf8'));
  expect(resources.get(key)?.spec.operations?.['knowledge.plans.list']?.input).toEqual({
    $ref: 'schemas/operations.json#/$defs/knowledge.plans.list'
  });
  expect(schemas.$defs['knowledge.plans.list']).toEqual({
    type: 'object',
    additionalProperties: false,
    properties: {},
    required: []
  });
});

// Everything the plugin page can set for the canvas must also be settable in
// a conversation: the chat tools carry it, their schema admits it, and what
// the schema lets through is what the host applies.
it('configures the video canvas from a conversation as well as from the page', async () => {
  const root = new URL('../packages/plugins/src/modules/knowledge-subscription/', import.meta.url);
  const catalog = await readFile(new URL('engine/catalog.json', root));
  const folder = await mkdtemp(join(tmpdir(), 'keeco-canvas-chat-'));
  const database = await SqliteDatabase.open(join(folder, 'settings.db'));
  try {
    const host = new KnowledgeSubscriptionHost(folder, undefined, database);
    Object.assign(host, { preparedSettings: { configuration: {} } });
    await host['loadOperatorEditableSettings']();
    // A real file the pair check will accept.
    const ffmpeg = join(folder, 'ffmpeg.exe');
    await writeFile(ffmpeg, '');
    let tools: ProducerTool[] = [];
    knowledgeTools(
      {
        configuration: {},
        bundle: {
          supply: { files: [{ path: 'engine/catalog.json', content: catalog }] },
          entries: [],
          platforms: []
        } as unknown as ProducerToolContext['bundle'],
        register(_adapter, definitions) {
          tools = definitions;
          return [];
        }
      },
      () => [],
      () => {
        throw new Error('the canvas is not read through the plan directory here');
      }
    );
    const save = tools.find((tool) => tool.id === 'knowledge.config.save')!;
    // What a model sends when the person asks for a vertical video.
    const said = save.schema.parse({
      ffmpeg,
      ffprobe: ffmpeg,
      networkHosts: [],
      videoOrientation: 'portrait'
    });
    await host.applyHostSettings(said);
    expect(host.videoOrientation()).toBe('portrait');
    // The page's own session reads it back through the same view.
    expect(host.hostSettingsView().videoOrientation).toBe('portrait');
    // A canvas that is not one of the two never reaches the host.
    expect(() =>
      save.schema.parse({ ffmpeg, ffprobe: ffmpeg, networkHosts: [], videoOrientation: 'square' })
    ).toThrow();
    expect(host.videoOrientation()).toBe('portrait');
    // The plans tool carries the window and the canvas the same way.
    const plan = tools.find((tool) => tool.id === 'knowledge.plans.save')!;
    expect(
      plan.schema.parse({
        name: '季报',
        sources: ['A'],
        focus: '',
        days: 90,
        orientation: 'portrait'
      })
    ).toMatchObject({ days: 90, orientation: 'portrait' });
    expect(() =>
      plan.schema.parse({ name: '季报', sources: ['A'], focus: '', days: 91 })
    ).toThrow();

    // The video tool: a format the request names wins over the host setting,
    // which is what the person gets when the request says nothing. With no
    // plan bound, the host setting is the only other source.
    let videoTools: ProducerTool[] = [];
    knowledgeTools(
      {
        configuration: {},
        bundle: {
          supply: { files: [{ path: 'engine/catalog.json', content: catalog }] },
          entries: [],
          platforms: []
        } as unknown as ProducerToolContext['bundle'],
        register(_adapter, definitions) {
          videoTools = definitions;
          return [];
        }
      },
      () => [],
      () => {
        throw new Error('the canvas is not read through the plan directory here');
      },
      async () => host.videoOrientation()
    );
    const video = videoTools.find((tool) => tool.id === 'knowledge.video')!;
    const actor = {
      ownerId: newEntityId(),
      tenantId: newEntityId(),
      userId: newEntityId()
    };
    const run = {} as Parameters<NonNullable<ProducerTool['prepare']>>[1];
    const canvas = async (args: Record<string, unknown>) =>
      ((await video.prepare!(args, run, actor)).arguments as { orientation: string }).orientation;
    // The host setting is portrait from the save above.
    expect(await canvas({})).toBe('portrait');
    // Said in the moment: it wins, in either direction.
    expect(await canvas({ orientation: 'landscape' })).toBe('landscape');
    expect(await canvas({ orientation: 'portrait' })).toBe('portrait');
    // Only the two canvases are heard; anything else falls back to the setting.
    expect(await canvas({ orientation: 'square' })).toBe('portrait');
    // And the tool's schema refuses what is not a canvas, so the model cannot
    // send one at all.
    expect(() => video.schema.parse({ orientation: 'square' })).toThrow();
    expect(video.schema.parse({ orientation: 'landscape' })).toEqual({ orientation: 'landscape' });
    expect(video.schema.parse({})).toEqual({});
  } finally {
    await database.close();
    await rm(folder, { recursive: true, force: true });
  }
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
  const written: { id: string; mime: string; text: string }[] = [];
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
            expect(input.messages).toMatchObject([
              {
                role: 'system',
                content: expect.stringContaining('不说明配图状态、下载权限或授权结论')
              },
              { role: 'user', content: expect.stringMatching(/"image_available":\s*false/) }
            ]);
            return {
              content: JSON.stringify({
                title: '协议验证简报',
                items: [{ title: '测试文章', text: '测试摘要', sources: ['S1'] }]
              })
            };
          case 'network.request': {
            accessed.push(input.url!);
            const listing = input.url === 'https://www.qbitai.com/';
            if (!listing && input.url !== url) throw Error('Unexpected source');
            return {
              status: 200,
              contentType: 'text/html;charset=utf-8',
              body: Buffer.from(listing ? `<a href="${url}">测试文章</a>` : article).toString(
                'base64'
              )
            };
          }
          case 'artifacts.write': {
            const id = newEntityId();
            written.push({
              id,
              mime: input.mime!,
              text: Buffer.from(input.body!, 'base64').toString('utf8')
            });
            return { id, mime: input.mime };
          }
          case 'artifacts.deliver':
            expect(written.find((a) => a.id === input.artifactId!)?.text).toContain(url);
            return {};
          case 'progress.report':
            return {};
          default:
            throw Error('Unexpected operation: ' + operation);
        }
      }
    }
  });
  expect(accessed).toEqual(['https://www.qbitai.com/', url]);
  expect(modelCalls).toBe(1);
  expect(result.isError).toBe(false);
  // The brief body is in the published Markdown, which the conversation lays out.
  // The text checkpoint written mid-run is also Markdown; the final copy is last.
  expect(written.filter((a) => a.mime === 'text/markdown').at(-1)?.text).toContain('协议验证简报');
  // The assistant gets a summary, not the body: handed the article and the image
  // links it repeats them above the card the delivery already rendered.
  const told = JSON.stringify(result.structuredContent);
  expect(result.structuredContent).toMatchObject({
    status: 'delivered',
    title: '协议验证简报',
    itemCount: 1,
    sources: ['量子位']
  });
  expect(result.structuredContent.notice).toContain('不需要复述简报内容');
  expect(told).not.toContain('测试摘要');
  expect(told).not.toContain('![来源配图]');
  // The article body and its picture credits are not handed over; only the
  // instruction not to repeat them mentions the word.
  expect(told).not.toContain('英伟达活动配图');
  expect(result.structuredContent).not.toHaveProperty('content');
  expect(result.structuredContent).not.toHaveProperty('articles');
  expect(result.structuredContent).not.toHaveProperty('report');
}, 30000);

// A custom source's pictures usually live on a CDN the person has not admitted
// yet. The host refuses that request by name, and the brief must say which CDN
// belongs to which source so the person can admit it, instead of silently
// leaving the article pictureless as if the picture did not exist.
it('reports each refused image CDN against the custom source whose article used it', async () => {
  const adapter = new URL(
    '../packages/plugins/src/modules/knowledge-subscription/engine/host-adapter.mjs',
    import.meta.url
  );
  const { createPluginEngine } = await import(adapter.href);
  const engine = await createPluginEngine({
    configuration: { bundledInterpreter: import.meta.resolve('pyodide') }
  });
  const origin = 'https://openai.com';
  const url = origin + '/index/story';
  const image = 'https://images.ctfassets.net/assets/cover.jpg';
  const other = 'https://cdn.other.example.net/pic.png';
  const article =
    '<meta property="article:published_time" content="' +
    new Date(Date.now() - 60_000).toISOString() +
    '"><meta property="og:image" content="' +
    image +
    '"><h1>测试文章</h1><article><p>' +
    '一段供采集协议验证使用的正文。'.repeat(15) +
    '</p><img src="' +
    other +
    '"></article>';
  const refused: string[] = [];
  const artifacts = new Map<string, string>();
  const result = await engine.call({
    toolName: 'knowledge.brief',
    arguments: {
      request: '生成简报',
      sources: ['OpenAI'],
      customSources: [{ name: 'OpenAI', listing: origin + '/news/rss.xml' }]
    },
    runId: newEntityId(),
    signal: AbortSignal.timeout(30000),
    assertCurrent: async () => {},
    host: {
      async call(operation: string, input: Record<string, string>) {
        switch (operation) {
          case 'capabilities':
            return ['model.chat', 'network.request', 'artifacts.write'];
          case 'model.chat':
            return {
              content: JSON.stringify({
                title: '协议验证简报',
                items: [{ title: '测试文章', text: '测试摘要', sources: ['S1'] }]
              })
            };
          case 'network.request': {
            const target = new URL(input.url!);
            if (target.origin !== origin) {
              // The allowlist admits the listing host only; every CDN is refused by name.
              refused.push(target.hostname);
              throw Error('app_host_network_scope_denied');
            }
            const listing = input.url === origin + '/news/rss.xml';
            if (!listing && input.url !== url) throw Error('Unexpected source');
            return {
              status: 200,
              contentType: 'text/html;charset=utf-8',
              body: Buffer.from(
                listing
                  ? `<rss><channel><item><title>测试文章</title><link>${url}</link></item></channel></rss>`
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
            return {};
          case 'progress.report':
            return {};
          default:
            throw Error('Unexpected operation: ' + operation);
        }
      }
    }
  });
  expect(result.isError).toBe(false);
  expect(refused).toEqual(
    expect.arrayContaining(['images.ctfassets.net', 'cdn.other.example.net'])
  );
  // The mapping is kept with the evidence; the assistant reads it in the notice.
  const evidence = [...artifacts.values()].find((text) => text.includes('"refusedImageHosts"'));
  expect(JSON.parse(evidence!).refusedImageHosts).toEqual({
    'images.ctfassets.net': ['OpenAI'],
    'cdn.other.example.net': ['OpenAI']
  });
  const told = result.structuredContent as { notice: string; [key: string]: unknown };
  expect(told.refusedImageHosts).toEqual({
    'images.ctfassets.net': ['OpenAI'],
    'cdn.other.example.net': ['OpenAI']
  });
  // The notice names each CDN with its source and points at the fix.
  expect(told.notice).toContain('来源 OpenAI，域名 images.ctfassets.net');
  expect(told.notice).toContain('来源 OpenAI，域名 cdn.other.example.net');
  expect(told.notice).toContain('下次生成简报或视频时这些来源的图片就能正常下载');
  expect(told.notice).toContain('knowledge.config.save');
  // The reply after admitting a host opens with the summary of this brief.
  expect(told.notice).toContain('以这句总结开头，原样使用，不要改写：');
  expect(told.notice).toContain('本次简报本期主题为');
  expect(told.notice).toContain('来源为OpenAI。');
}, 60000);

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
  const published = new Date(Date.now() - 60000);
  let evidence: { articles: { source: string }[] } = { articles: [] };
  const pages: Record<string, string> = {
    '/a.xml': `<rss><channel><item><title>A</title><link>${a}</link><pubDate>${published.toUTCString()}</pubDate></item><item><title>Undated</title><link>${a}?other</link><pubDate>unknown</pubDate></item></channel></rss>`,
    '/b.xml': `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>B</title><link href="${b}"/><published>${published.toISOString()}</published></entry><entry><title>Edit</title><link href="${b}?other"/><updated>${published.toISOString()}</updated></entry></feed>`,
    '/news': `<article><h2><a href="/story-c">C</a></h2></article><a href="https://elsewhere.example.com/x">outside</a>`
  };
  for (const path of ['/story-a', '/story-b', '/story-c'])
    pages[path] =
      '<article><h1>' +
      path +
      '</h1>' +
      (path === '/story-c' ? `<time datetime="${published.toISOString()}"></time>` : '') +
      '<p>' +
      '文章正文。'.repeat(40) +
      '</p></article>';
  const seen: string[] = [];
  const network = async (_operation: string, { url }: { url: string }, preview = false) => {
    expect(new URL(url).origin).toBe(origin);
    const path = new URL(url).pathname;
    seen.push(path);
    expect(pages[path]).toBeDefined();
    const body =
      preview && path.startsWith('/story-')
        ? pages[path]!.replace(
            '</article>',
            '<img src="https://cdn.example.org/a.jpg"><img src="https://cdn.example.org/b.jpg">' +
              '<img src="/same-site.jpg"></article>'
          )
        : pages[path]!;
    return {
      status: 200,
      contentType: path.endsWith('.xml') ? 'application/xml' : 'text/html',
      body: Buffer.from(body).toString('base64')
    };
  };
  const interpreter = import.meta.resolve('pyodide');
  for (const [listing, article] of [
    ['/a.xml', a],
    ['/b.xml', b],
    ['/news', origin + '/story-c']
  ]) {
    const result = await previewKnowledgeSource({
      listing: origin + listing,
      interpreter,
      signal: AbortSignal.timeout(20000),
      host: { call: (operation: string, input: { url: string }) => network(operation, input, true) }
    });
    expect(result.articles).toEqual([{ url: article, title: new URL(article!).pathname }]);
    expect(result.imageHosts).toEqual(['cdn.example.org']);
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
        if (op === 'artifacts.write') {
          if (input.mime === 'application/json')
            evidence = JSON.parse(Buffer.from(input.body!, 'base64').toString('utf8'));
          return { id: newEntityId(), mime: input.mime };
        }
        return {};
      }
    }
  });
  // Both feeds were collected; the articles live in the evidence, not in what
  // the assistant is handed.
  expect(evidence.articles.map((article: { source: string }) => article.source)).toEqual([
    'A',
    'B'
  ]);
  expect(result.structuredContent).toMatchObject({
    status: 'delivered',
    itemCount: 1,
    sources: ['A', 'B']
  });
  expect(seen).not.toContain('/x');
}, 60000);

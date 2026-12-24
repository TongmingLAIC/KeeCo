import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localizedAsset } from '@keeco/contracts';
import { isEntityId, newEntityId } from '@keeco/ids';
import { knowledgeBriefArguments } from '@keeco/plugins/knowledge-subscription/host/service';
import { configSchema } from '@keeco/config';
import { expect, it, vi } from 'vitest';
import { SafeWebTransport } from '@keeco/websearch';
import { invokeNativePeerTool } from './helpers/native-peer-tool.js';
import { startPersonalLocal } from '../apps/api/src/local-entry.js';

it.each(['unconfigured', 'brief', 'video'])(
  'lists the shipped plugin and projects only configured knowledge operations (%s)',
  async (mode) => {
    const video = mode === 'video';
    const root = await mkdtemp(join(tmpdir(), 'keeco-knowledge-plugin-'));
    const origin = 'http://127.0.0.1';
    const key = randomBytes(32);
    let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
    try {
      const sourceFile = join(root, 'sources.json');
      const sources = JSON.stringify([
        { name: '科技日报', listing: 'https://example.org/news' },
        { name: '其他新闻', listing: 'https://example.org/other' },
        { name: '其他站点', listing: 'https://other.example.net/news' }
      ]);
      await writeFile(sourceFile, sources);
      host = await startPersonalLocal(
        configSchema.parse({
          personal: { dataRoot: join(root, 'data') },
          artifacts: { directory: join(root, 'attachments') },
          identity: { mode: 'local-default', localOrigin: origin, cookieName: 'knowledge_test' },
          // networkHosts / ffmpeg / ffprobe are page-owned: the YAML override
          // below only selects custom sources.
          knowledgeSubscription:
            mode === 'unconfigured'
              ? undefined
              : {
                  configuration: {
                    sourcesPath: sourceFile,
                    sourcesSha256: createHash('sha256').update(sources).digest('hex'),
                    ...(video ? { videoRoot: join(root, 'video') } : {})
                  }
                },
          logging: { level: 'silent' }
        }),
        {
          admissionRuns: true,
          userTerminalHome: join(root, 'home'),
          hostKey: {
            id: 'test',
            state: async () => 'available',
            current: async () => ({ keyId: 'test', key }),
            historical: async () => null,
            close: async () => {}
          }
        }
      );
      const login = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'knowledge-test' });
      const headers = { host: '127.0.0.1', origin, cookie: 'knowledge_test=' + login.token };
      const packages = await host.app.inject({ url: '/api/v1/standard-plugins/packages', headers });
      expect(packages.statusCode).toBe(200);
      const shipped = packages
        .json()
        .builtins.find((row: { hostKey?: string }) => row.hostKey === 'knowledge-subscription');
      expect(shipped).toBeDefined();
      expect(localizedAsset(shipped, 'zh-CN').name).toBe('KeeCo 内容订阅');
      const before = await host.app.inject({
        url: '/api/v1/knowledge-subscription/plans',
        headers
      });
      expect(before.statusCode, before.body).toBe(mode === 'unconfigured' ? 409 : 200);
      const historyUrl = '/api/v1/knowledge-subscription/history?day=2026-12-17';
      if (mode === 'unconfigured') {
        const installations = await host.app.inject({
          url: '/api/v1/standard-plugins/installations',
          headers
        });
        const { installation } = installations
          .json()
          .find((row: { revision: { digest: string } }) => row.revision.digest === shipped.digest);
        expect(installation.observedState).toBe('installed_disabled');
        const enable = await host.app.inject({
          method: 'POST',
          url: '/api/v1/standard-plugins/installations/' + installation.id + '/enable',
          headers,
          payload: {
            expectedControlVersion: installation.controlVersion,
            approvedDigest: shipped.digest
          }
        });
        expect(enable.statusCode).toBe(200);
      }
      const history = await host.app.inject({ url: historyUrl, headers });
      expect(history.statusCode).toBe(200);
      expect(history.json()).toEqual({ issues: [], next: null });
      expect(
        (await host.app.inject({ url: historyUrl + '&before=invalid', headers })).statusCode
      ).toBe(400);
      const catalog = await host.app.inject({ url: '/api/v1/session-plugins', headers });
      expect(catalog.statusCode).toBe(200);
      const item = catalog
        .json()
        .items.find((row: { packageKey: string }) => row.packageKey === 'knowledge-subscription');
      expect(shipped.hostRequirement).toBeUndefined();
      const operations = [
        'knowledge.brief',
        'knowledge.video',
        'knowledge.plans.list',
        'knowledge.plans.save',
        'knowledge.plans.remove',
        'knowledge.sources.preview',
        'knowledge.sources.add',
        'knowledge.sources.update',
        'knowledge.sources.remove',
        'knowledge.speech.get',
        'knowledge.speech.save',
        'knowledge.speech.verify',
        'knowledge.speech.voice.remove',
        'knowledge.config.get',
        'knowledge.config.save'
      ];
      // The catalog groups operations by feature (plans, sources, settings,
      // speech), so the projection order is not part of the contract: compare
      // as sets rather than positionally.
      expect(item?.selection).toMatchObject({
        cordis: { sourceNamespace: 'bundled', packageKey: 'knowledge-subscription' }
      });
      const sorted = (values: readonly string[]) => [...values].sort();
      expect(sorted(item?.selection?.operations ?? [])).toEqual(sorted(operations));
      const compose = (selection: unknown) =>
        host!.app.inject({
          method: 'POST',
          url: '/api/v1/session-plugins/compose',
          headers,
          payload: { plugins: [selection] }
        });
      expect((await compose(item.selection)).statusCode).toBe(200);
      if (!video) {
        const url = '/api/v1/knowledge-subscription/plans';
        // Every entry of the sources file is listed: built-in listing hosts are
        // always admitted, including one on a host in no operator allow-list.
        // Untrusted addresses are refused at the custom-source boundary
        // (`sources/preview`), which the unconfigured case covers.
        const sources =
          mode === 'unconfigured'
            ? ['量子位', '机器之心', 'InfoQ 中文站 · AI']
            : ['科技日报', '其他新闻', '其他站点'];
        const body = { name: '工程周报', sources: [sources[0]], focus: '部署成本' };
        const save = (payload: unknown, path = url) =>
          host!.app.inject({
            method: 'POST',
            url: path,
            headers,
            payload: payload as Record<string, unknown>
          });
        expect(
          (await host.app.inject({ url, headers: { host: headers.host, origin } })).statusCode
        ).toBe(401);
        const initial = await host.app.inject({ url, headers });
        const hostnames =
          mode === 'unconfigured'
            ? ['www.qbitai.com', 'www.jiqizhixin.com', 'www.infoq.cn']
            : ['example.org', 'example.org', 'other.example.net'];
        expect(initial.json()).toEqual({
          sources,
          builtinSources: sources.map((name, index) => ({ name, hostname: hostnames[index] })),
          plans: [],
          videoAvailable: false
        });
        // A plan may only reference sources that are in the catalog.
        expect((await save({ ...body, sources: ['目录外的来源'] })).statusCode).toBe(409);
        const saved = await save(body);
        expect(saved.statusCode).toBe(200);
        const plan = saved.json();
        expect(isEntityId(plan.id)).toBe(true);
        // Saved without either, so the plan carries the defaults.
        expect(plan).toMatchObject({ days: 5, orientation: 'follow' });
        // Out of range is refused by name; the top of the range is accepted.
        expect((await save({ ...body, days: 0 })).statusCode).toBe(400);
        expect((await save({ ...body, days: 91 })).statusCode).toBe(400);
        expect((await save({ ...body, orientation: 'square' })).statusCode).toBe(400);
        const wide = await save({ ...body, name: '季度回顾', days: 90, orientation: 'portrait' });
        expect(wide.statusCode).toBe(200);
        expect(wide.json()).toMatchObject({ days: 90, orientation: 'portrait' });
        // The database orders these names by their stored string value.
        expect((await host.app.inject({ url, headers })).json().plans).toEqual([wide.json(), plan]);
        const choice = { ...item.selection, config: { planId: plan.id } };
        expect((await compose({ ...choice, config: { planId: newEntityId() } })).statusCode).toBe(
          422
        );
        expect((await compose({ ...choice, config: { plan } })).statusCode).toBe(422);
        const sealed = await compose(choice);
        expect(sealed.statusCode).toBe(200);
        const config = sealed.json().entries[0].config;
        expect(config).toEqual({ plan });
        const edited = { ...body, sources: [sources[1]], focus: '推理性能', version: plan.version };
        const update = url + '/' + plan.id + '/update';
        expect((await save(edited, update)).json()).toMatchObject({
          id: plan.id,
          version: 2,
          focus: '推理性能'
        });
        expect((await save(edited, update)).statusCode).toBe(409);
        expect((await compose(choice)).json().entries[0].config.plan.sources).toEqual([sources[1]]);
        // The sealed snapshot still carries the window it was saved with.
        expect((await compose(choice)).json().entries[0].config.plan).toMatchObject({
          days: 5,
          orientation: 'follow'
        });
        expect(
          knowledgeBriefArguments({ request: '本周新闻', sources: [sources[1]] }, [
            { selection: choice, entry: { config } }
          ])
        ).toEqual({
          request: '本周新闻\n\n订阅方案关注点：部署成本',
          sources: [sources[0]],
          days: 5
        });
        // A number of days the request itself names wins over the plan's.
        const week = [{ selection: choice, entry: { config: { plan: { ...plan, days: 7 } } } }];
        expect(
          knowledgeBriefArguments({ request: '本周新闻', sources: [sources[1]], days: 3 }, week)
        ).toMatchObject({ days: 3 });
        expect(
          knowledgeBriefArguments({ request: '本周新闻', sources: [sources[1]] }, week)
        ).toMatchObject({ days: 7 });
        // Without a plan the request is left alone: the worker's own default.
        expect(knowledgeBriefArguments({ request: '本周新闻' }, undefined)).toEqual({
          request: '本周新闻'
        });
      }
      if (mode === 'unconfigured') {
        const bindings = await host.app.inject({
          url: '/api/v1/standard-plugins/installations',
          headers
        });
        const installationId = bindings
          .json()
          .find((row: { revision: { digest: string } }) => row.revision.digest === shipped.digest)
          .installation.id;
        const sessionHost = {
          runtime: host,
          headers,
          installationId,
          plugins: [
            { ...item.selection, operations: ['knowledge.plans.list', 'knowledge.plans.save'] }
          ]
        };
        const fields = { name: '会话订阅', sources: ['量子位'], focus: '' };
        const saved = await invokeNativePeerTool(sessionHost, 'knowledge.plans.save', fields);
        expect(saved).toMatchObject({ ...fields, version: 1 });
        const listed = await invokeNativePeerTool(sessionHost, 'knowledge.plans.list', {});
        expect(listed).toMatchObject({
          sources: ['量子位', '机器之心', 'InfoQ 中文站 · AI'],
          plans: expect.arrayContaining([saved])
        });
        const fromPage = await host.app.inject({
          url: '/api/v1/knowledge-subscription/plans',
          headers
        });
        expect(fromPage.json()).toEqual(listed);
        const listing = 'https://journal.example.org/news';
        const post = (suffix: string, payload: object) =>
          host!.app.inject({
            method: 'POST',
            url: '/api/v1/knowledge-subscription/' + suffix,
            headers,
            payload
          });
        const source = { name: '期刊', listing };
        expect((await post('sources', source)).statusCode).toBe(409);
        expect(
          (await post('sources/preview', { listing: 'https://127.0.0.1/news' })).statusCode
        ).toBe(400);
        const network = vi
          .spyOn(SafeWebTransport.prototype, 'request')
          .mockImplementation(async (req) => {
            const url = new URL(req.url);
            expect(url.origin).toBe('https://journal.example.org');
            req.authorizeUrl?.(req.url);
            await req.policy();
            const pages: Record<string, string> = {
              '/robots.txt': 'User-agent: *\nAllow: /',
              '/news': '<article><a href="/story">期刊文章</a></article>',
              '/story':
                '<article><h1>期刊文章</h1><time datetime="2026-11-18"></time><p>' +
                '期刊正文。'.repeat(40) +
                '</p><img src="https://media.example.org/photo.jpg">' +
                '<img src="https://media.example.org/second.jpg">' +
                '<img src="https://assets.example.org/cover.jpg">' +
                '<img src="https://i.qbitai.com/cover.jpg">' +
                '<img src="https://127.0.0.1/photo.jpg"><img src="/local.jpg"></article>'
            };
            return {
              finalUrl: req.url,
              statusCode: 200,
              truncated: false,
              contentType: url.pathname === '/robots.txt' ? 'text/plain' : 'text/html',
              body: Buffer.from(pages[url.pathname]!),
              revalidate: async () => {
                await req.policy();
              }
            };
          });
        try {
          const preview = await post('sources/preview', { listing });
          expect(preview.statusCode, preview.body).toBe(200);
          expect(preview.json().articles).toEqual([
            { url: 'https://journal.example.org/story', title: '期刊文章' }
          ]);
          expect(preview.json().imageHosts).toEqual(['assets.example.org', 'media.example.org']);
          const hostSettings = await host.app.inject({
            url: '/api/v1/knowledge-subscription/host-settings',
            headers
          });
          expect(hostSettings.json().networkHosts).toEqual([]);
          const sourceHost = {
            ...sessionHost,
            plugins: [{ ...item.selection, operations: ['knowledge.sources.add'] }]
          };
          expect(
            (await post('sources', { ...source, imageHosts: ['unlisted.example.org'] })).statusCode
          ).toBe(409);
          const savedSource = await post('sources', {
            ...source,
            imageHosts: ['media.example.org']
          });
          expect(savedSource.statusCode, savedSource.body).toBe(200);
          expect(savedSource.json()).toMatchObject(source);
          const config = await host.app.inject({
            url: '/api/v1/knowledge-subscription/host-settings',
            headers
          });
          expect(config.json().cdnHosts).toEqual([
            { host: 'media.example.org', sourceName: source.name }
          ]);
          const added = await invokeNativePeerTool(sourceHost, 'knowledge.sources.add', source);
          expect(added).toEqual(savedSource.json());
          expect((await post('sources', source)).json()).toEqual(added);
          expect((await post('sources', { ...source, name: '重名网址' })).statusCode).toBe(409);
          const mixed = await post('plans', {
            name: '多来源',
            sources: ['量子位', '期刊'],
            focus: ''
          });
          expect(mixed.statusCode).toBe(200);
          const selection = {
            ...item.selection,
            operations: ['knowledge.brief'],
            config: { planId: mixed.json().id }
          };
          expect((await compose(selection)).json().entries[0].config.plan.sources).toEqual([
            '量子位',
            '期刊'
          ]);
        } finally {
          network.mockRestore();
        }
      }
      expect(
        (await compose({ ...item.selection, operations: ['knowledge.unconfigured'] })).statusCode
      ).toBe(422);
    } finally {
      await host?.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  60000
);

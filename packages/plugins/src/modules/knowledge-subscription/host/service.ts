import { pathToFileURL } from 'node:url';
import type { SafeWebTransport } from '@keeco/websearch';
import { pluginNetworkReader } from '../../../composition/network-reader.js';
import { KnowledgeSubscriptionError, type KnowledgeSubscriptionPlans } from './plans.js';
import type { LocalActor } from '../../../composition/local-authority-contracts.js';
import { basename, dirname, join } from 'node:path';
import {
  isKnowledgeSubscription,
  knowledgeSourcePreview,
  knowledgeSessionConfig
} from '@keeco/contracts';
import type { BoundSessionPlugin, RunRecord } from '@keeco/agent-runtime';
import { z } from 'zod';
import type { HostBundle } from '@keeco/plugins/composition';
import { materialize, realDirectory, type SkillSnapshot } from '../../skills/host/snapshots.js';
import type { ProducerToolContext } from '../../../composition/producer-contracts.js';

type Configuration = { configuration: Record<string, string>; networkHosts: string[] };

/** The desktop supplies an offline interpreter unless its operator selected a native runtime. */
export class KnowledgeSubscriptionHost {
  private snapshot?: { parent: string; name: string; upload: SkillSnapshot };
  private preparedSettings?: Configuration;
  get settings() {
    if (!this.preparedSettings) throw Error('knowledge_host_not_initialized');
    return this.preparedSettings;
  }
  constructor(
    private readonly directory: string,
    private readonly override?: Configuration
  ) {}

  async initialize(bundle: HostBundle) {
    const parent = await realDirectory(
      dirname(this.directory),
      basename(this.directory),
      'packages'
    );
    const name = bundle.supply.digest.slice(7);
    const upload = {
      files: bundle.supply.files.map((file) => ({
        path: file.path,
        base64: Buffer.from(file.content).toString('base64')
      }))
    };
    const directory = await materialize(parent, name, upload);
    if (this.override) {
      // Merge onto the shipped defaults so a partial operator override (e.g.
      // only speech + ffmpeg for video) keeps the portable crawler working.
      // Absolute tool paths from the operator win; relative values are
      // rejected by the adapters that consume them.
      const sourceFile = bundle.supply.files.find(
        (f) => f.path === 'python/tech_news/sources.json'
      );
      if (!sourceFile) throw Error('knowledge_sources_missing');
      const defaultConfiguration: Record<string, string> = {
        modelTimeoutMs: '60000',
        bundledInterpreter: import.meta.resolve('pyodide'),
        sourcesPath: join(directory, sourceFile.path),
        sourcesSha256: sourceFile.digest.replace(/^sha256:/, '')
      };
      const merged: Record<string, string> = { ...defaultConfiguration };
      for (const [key, value] of Object.entries(this.override.configuration)) {
        if (value !== '' && value !== undefined) merged[key] = value;
        else if (Object.hasOwn(merged, key)) delete merged[key];
      }
      const configured = new Set(this.override.networkHosts ?? []);
      const sources = z
        .array(z.object({ listing: z.url({ protocol: /^https$/ }) }))
        .min(1)
        .parse(JSON.parse(new TextDecoder().decode(sourceFile.content)));
      // Built-in listing hosts and their image CDNs are always admitted: an
      // override listing narrower hosts must not silently break images for
      // the built-in sources the operator did not remove.
      for (const { listing } of sources) configured.add(new URL(listing).hostname);
      for (const host of [
        'i.qbitai.com',
        'image.jiqizhixin.com',
        'static001.geekbang.org',
        'static001.infoq.cn',
        'media001.geekbang.org'
      ])
        configured.add(host);
      this.preparedSettings = { configuration: merged, networkHosts: [...configured] };
    } else {
      const sourceFile = bundle.supply.files.find(
        (f) => f.path === 'python/tech_news/sources.json'
      );
      if (!sourceFile) throw Error('knowledge_sources_missing');
      const sources = z
        .array(z.object({ listing: z.url({ protocol: /^https$/ }) }))
        .min(1)
        .parse(JSON.parse(new TextDecoder().decode(sourceFile.content)));
      this.preparedSettings = {
        configuration: {
          modelTimeoutMs: '60000',
          bundledInterpreter: import.meta.resolve('pyodide'),
          sourcesPath: join(directory, sourceFile.path),
          sourcesSha256: sourceFile.digest.replace(/^sha256:/, '')
        },
        networkHosts: [
          ...new Set([
            ...sources.map(({ listing }) => new URL(listing).hostname),
            'i.qbitai.com',
            'image.jiqizhixin.com',
            'static001.geekbang.org',
            'static001.infoq.cn',
            'media001.geekbang.org'
          ])
        ]
      };
    }
    this.snapshot = { parent, name, upload };
    return { directory, configuration: this.settings.configuration };
  }

  async preview(
    listing: string,
    network: SafeWebTransport,
    tenantId: string,
    check: () => Promise<void>,
    caller?: AbortSignal
  ) {
    await this.validateProgram('bundle.knowledge-subscription');
    const { parent, name } = this.snapshot!;
    const { previewKnowledgeSource } = await import(
      pathToFileURL(join(parent, name, 'engine/host-adapter.mjs')).href
    );
    const signal = AbortSignal.any([AbortSignal.timeout(45000), ...(caller ? [caller] : [])]);
    const reader = pluginNetworkReader(
      network,
      [new URL(listing).hostname],
      tenantId,
      signal,
      check
    );
    try {
      const result = await previewKnowledgeSource({
        listing,
        interpreter: import.meta.resolve('pyodide'),
        signal,
        host: {
          call(operation: string, value: unknown) {
            if (operation !== 'network.request') throw Error('knowledge_preview_network_only');
            return reader(value);
          }
        }
      });
      if (result.reason === 'listing')
        throw new KnowledgeSubscriptionError(
          '无法读取这个栏目或订阅地址，请检查网址和网站访问状态。',
          422
        );
      const parsed = knowledgeSourcePreview.safeParse({ listing, articles: result.articles });
      if (parsed.success) return parsed.data;
    } catch (error) {
      if (error instanceof KnowledgeSubscriptionError) throw error;
      caller?.throwIfAborted();
      if (signal.aborted) {
        const message = '来源响应超时，请重试或更换栏目网址。';
        throw new KnowledgeSubscriptionError(message, 504);
      }
    }
    const message =
      '未找到可读取正文和发布日期的同站文章。请检查网址，或试试该网站的 RSS 或 Atom 订阅地址。';
    throw new KnowledgeSubscriptionError(message, 422);
  }

  async validateProgram(id: string) {
    if (id !== 'bundle.knowledge-subscription' || !this.snapshot)
      throw Error('knowledge_plugin_dispatch_required');
    const { parent, name, upload } = this.snapshot;
    await materialize(parent, name, upload);
  }
}

// Use the owner-validated snapshot sealed for this run, even after the plan is edited.
export function knowledgeBriefArguments(
  args: Record<string, unknown>,
  composition:
    | ReadonlyArray<{ selection: BoundSessionPlugin['selection']; entry: { config?: unknown } }>
    | undefined
) {
  const entry = composition?.find((row) => isKnowledgeSubscription(row.selection));
  const { plan } = knowledgeSessionConfig.parse(entry?.entry.config ?? {});
  if (
    entry &&
    isKnowledgeSubscription(entry.selection) &&
    entry.selection.config?.planId !== plan?.id
  )
    throw Error('订阅方案与本次会话不匹配，请重新选择。');
  if (!plan) return args;
  return {
    ...args,
    sources: plan.sources,
    request: plan.focus ? `${args.request}\n\n订阅方案关注点：${plan.focus}` : args.request
  };
}

const operationLabels = {
  'knowledge.brief': '生成简报',
  'knowledge.video': '制作视频',
  'knowledge.plans.list': '查看订阅来源和方案',
  'knowledge.plans.save': '保存订阅方案',
  'knowledge.sources.preview': '预览订阅来源',
  'knowledge.sources.add': '添加订阅来源',
  'knowledge.speech.get': '查看配音设置',
  'knowledge.speech.save': '保存配音设置'
} as const;

export function knowledgeTools(
  options: ProducerToolContext,
  networkHosts: string[],
  directory: () => KnowledgeSubscriptionPlans
) {
  const file = options.bundle.supply.files.find((f) => f.path === 'engine/catalog.json');
  if (!file) throw Error('knowledge_tool_catalog_missing');
  const catalog = z
    .object({
      tools: z.array(
        z.object({
          name: z.enum([
            'knowledge.brief',
            'knowledge.video',
            'knowledge.plans.list',
            'knowledge.plans.save',
            'knowledge.sources.preview',
            'knowledge.sources.add',
            'knowledge.speech.get',
            'knowledge.speech.save'
          ]),
          description: z.string(),
          inputSchema: z.record(z.string(), z.unknown())
        })
      )
    })
    .parse(JSON.parse(new TextDecoder().decode(file.content)));
  return options
    .register(
      'engine/host-adapter.mjs',
      catalog.tools.map((tool) => ({
        id: tool.name,
        description: tool.description,
        schema: z.fromJSONSchema(tool.inputSchema) as z.ZodObject,
        sideEffect: tool.name === 'knowledge.plans.list' ? 'none' : 'external-unknown',
        display: {
          provider: '知识订阅',
          operation: operationLabels[tool.name]
        },
        resources: 'host',
        readOnlyBrowser: () => true,
        // Brief and video share the merged host list: built-in listings, image
        // CDNs, operator networkHosts, and listing hosts of custom sources in
        // the current plan. Video re-downloads deferred images through
        // network.request and must see the same custom listing hosts as brief.
        ...(tool.name === 'knowledge.brief' || tool.name === 'knowledge.video'
          ? {
              networkHosts,
              prepare: async (args: Record<string, unknown>, run: RunRecord, actor: LocalActor) => {
                const effective = knowledgeBriefArguments(args, run.binding?.pluginComposition);
                const names = z.array(z.string()).optional().parse(effective.sources);
                const customSources = names
                  ? await directory().selectedCustomSources(actor, names)
                  : [];
                const hosts = [
                  ...new Set([
                    ...networkHosts,
                    ...customSources.map((source) => new URL(source.listing).hostname)
                  ])
                ];
                return {
                  arguments:
                    tool.name === 'knowledge.brief'
                      ? customSources.length
                        ? { ...effective, customSources }
                        : effective
                      : args,
                  networkHosts: hosts
                };
              }
            }
          : {}),
        capabilities:
          tool.name !== 'knowledge.brief' && tool.name !== 'knowledge.video'
            ? [tool.name]
            : [
                'model.chat',
                'artifacts.write',
                'progress.report',
                'artifacts.deliver',
                ...(tool.name === 'knowledge.brief'
                  ? ['network.request']
                  : [
                      'artifacts.context',
                      'artifacts.read',
                      'speech.synthesize',
                      'video.render',
                      'ids.allocate',
                      // Pending image top-up: the video pass re-downloads brief
                      // candidates the brief pass deferred for budget reasons.
                      'network.request'
                    ])
              ]
      }))
    )
    .filter(
      (tool) =>
        !!options.configuration.ffmpeg ||
        (tool.id !== 'knowledge.speech.get' && tool.id !== 'knowledge.speech.save')
    );
}

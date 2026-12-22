import { pathToFileURL } from 'node:url';
import { WebSearchError, type SafeWebTransport } from '@keeco/websearch';
import { pluginNetworkReader } from '../../../composition/network-reader.js';
import { KnowledgeSubscriptionError, type KnowledgeSubscriptionPlans } from './plans.js';
import type { LocalActor } from '../../../composition/local-authority-contracts.js';
import { basename, dirname, join } from 'node:path';
import { stat } from 'node:fs/promises';
import {
  isKnowledgeSubscription,
  knowledgeSourcePreview,
  knowledgeSessionConfig,
  hostNetworkHostLimit,
  isPublicHost,
  subscriptionPlanDays
} from '@keeco/contracts';
import type { BoundSessionPlugin, RunRecord } from '@keeco/agent-runtime';
import { z } from 'zod';
import type { HostBundle } from '@keeco/plugins/composition';
import { materialize, realDirectory, type SkillSnapshot } from '../../skills/host/snapshots.js';
import type { ProducerToolContext } from '../../../composition/producer-contracts.js';
import {
  cdnSettingsLock,
  cdnTable,
  initializeCdnSettings,
  insertCdn,
  upsertCdnWithSource,
  type CdnStore
} from './cdn-settings.js';

/** Host-level settings derived from config.yaml. FFmpeg/FFprobe and the extra CDN
 *  allowlist are deliberately absent: they live in SQLite and are edited on the
 *  plugin page or through chat. */
type Configuration = { configuration: Record<string, string> };

/**
 * Timeout for one host model call (brief and video script generation), in
 * milliseconds. Fixed in code: it is not an operator or page setting, so a
 * `modelTimeoutMs` entry left in config.yaml or in the saved settings table
 * is ignored. The host capability accepts at most 120000.
 */
const modelTimeoutMs = '120000';

/** User-editable keys persisted in SQLite: ffmpeg and ffprobe come ONLY from
 *  the plugin page or chat saves. The YAML override never seeds them, so the
 *  page stays the single source of truth. `videoOrientation` is the canvas a
 *  video is drawn on when the plan follows the host setting. */
const hostSettingKeys = ['ffmpeg', 'ffprobe', 'videoOrientation'] as const;
const hostSettingsDomain = 'knowledge-subscription-host-settings';
const hostPathPattern = /^(?:[a-zA-Z]:[\\/].+|\/(?!\/).+)$/;
/** YAML override keys that no longer reach the live configuration. */
const yamlIgnoredConfigurationKeys = ['ffmpeg', 'ffprobe', 'modelTimeoutMs'] as const;
export type KnowledgeVideoOrientation = 'landscape' | 'portrait';
/** Image CDNs of the built-in sources; always admitted. */
const builtinImageHosts = [
  'i.qbitai.com',
  'image.jiqizhixin.com',
  'static001.geekbang.org',
  'static001.infoq.cn',
  'media001.geekbang.org'
] as const;

/** A usable FFmpeg/FFprobe path: a regular file that exists right now. A missing
 *  file, a directory or an unreadable path all mean "not configured", so a path
 *  deleted or replaced after it was saved never counts as available.
 *  Callers pass values that already satisfy `hostPathPattern`, which is what
 *  keeps this off the network: that pattern rejects `\\host\share` UNC paths,
 *  and a `//host/share` path is rejected by Node on Windows before any I/O.
 *  A reachable-looking UNC path can otherwise block for seconds, and this runs
 *  on the plugin page's request path. */
async function executablePresent(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * The operator's `knowledgeSubscription.configuration` from config.yaml merged
 * onto the shipped defaults, so a partial override (e.g. only sources + native
 * Python) keeps the portable crawler working. An empty value removes a default.
 * Keys in `yamlIgnoredConfigurationKeys` never apply: ffmpeg/ffprobe are owned
 * by the plugin page and the model timeout is fixed in code.
 */
export function mergeHostConfiguration(
  defaults: Record<string, string>,
  override: Record<string, string>
): Record<string, string> {
  const merged: Record<string, string> = { ...defaults };
  for (const [key, value] of Object.entries(override)) {
    if ((yamlIgnoredConfigurationKeys as readonly string[]).includes(key)) continue;
    if (value !== '' && value !== undefined) merged[key] = value;
    else if (Object.hasOwn(merged, key)) delete merged[key];
  }
  return merged;
}

/** The desktop supplies an offline interpreter unless its operator selected a native runtime. */
export class KnowledgeSubscriptionHost {
  private snapshot?: { parent: string; name: string; upload: SkillSnapshot };
  private preparedSettings?: Configuration;
  get settings() {
    if (!this.preparedSettings) throw Error('knowledge_host_not_initialized');
    return this.preparedSettings;
  }
  /** Built-in listing hosts and image CDNs. Never edited at runtime. */
  private builtinNetworkHosts = new Set<string>();
  /** Hosts added on the plugin page or through chat. */
  private extraNetworkHosts = new Map<string, string | null>();
  /** Stable array identity: tool registrations capture it once, so live edits mutate in place. */
  private readonly admittedNetworkHosts: string[] = [];
  /** The network allowlist in effect: built-in hosts plus the user's extra hosts. */
  get networkHosts(): readonly string[] {
    return this.admittedNetworkHosts;
  }

  constructor(
    private readonly directory: string,
    private readonly override?: Configuration,
    private readonly settingsStore?: CdnStore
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
    const sourceFile = bundle.supply.files.find((f) => f.path === 'python/tech_news/sources.json');
    if (!sourceFile) throw Error('knowledge_sources_missing');
    const sources = z
      .array(z.object({ listing: z.url({ protocol: /^https$/ }) }))
      .min(1)
      .parse(JSON.parse(new TextDecoder().decode(sourceFile.content)));
    // Built-in listing hosts and their image CDNs are always admitted.
    this.builtinNetworkHosts = new Set([
      ...sources.map(({ listing }) => new URL(listing).hostname),
      ...builtinImageHosts
    ]);
    const defaultConfiguration: Record<string, string> = {
      modelTimeoutMs,
      bundledInterpreter: import.meta.resolve('pyodide'),
      sourcesPath: join(directory, sourceFile.path),
      sourcesSha256: sourceFile.digest.replace(/^sha256:/, '')
    };
    this.preparedSettings = {
      configuration: this.override
        ? mergeHostConfiguration(defaultConfiguration, this.override.configuration)
        : defaultConfiguration
    };
    this.snapshot = { parent, name, upload };
    await this.loadOperatorEditableSettings();
    return { directory, configuration: this.settings.configuration };
  }

  /** SQLite-backed values saved from the plugin page or chat win over the YAML seed. */
  private async loadOperatorEditableSettings() {
    if (!this.settingsStore) {
      this.syncAdmittedNetworkHosts();
      return;
    }
    await this.settingsStore.migrate(hostSettingsDomain, 1, [
      {
        sql: `CREATE TABLE knowledge_subscription_host_settings (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      )`
      }
    ]);
    await initializeCdnSettings(this.settingsStore);
    const { rows } = await this.settingsStore.query(
      'SELECT key,value FROM knowledge_subscription_host_settings'
    );
    for (const row of rows) {
      const key = String(row.key);
      const value = String(row.value);
      if ((hostSettingKeys as readonly string[]).includes(key)) {
        // An explicitly saved empty value means "configured off"; only an
        // absent row leaves the shipped default in place.
        this.settings.configuration[key] = value;
      }
    }
    await this.refreshCdnHosts();
  }

  private syncAdmittedNetworkHosts() {
    // Keep the array identity stable: tool registrations captured the
    // networkHosts reference at startup, so live edits must mutate in place.
    const merged = new Set([...this.builtinNetworkHosts, ...this.extraNetworkHosts.keys()]);
    this.admittedNetworkHosts.splice(0, this.admittedNetworkHosts.length, ...merged);
  }

  async refreshCdnHosts() {
    if (!this.settingsStore) {
      this.syncAdmittedNetworkHosts();
      return;
    }
    const { rows } = await this.settingsStore.query(
      `SELECT host,source_name FROM ${cdnTable} ORDER BY host`
    );
    this.extraNetworkHosts = new Map(
      rows.map((row) => [
        String(row.host),
        row.source_name == null ? null : String(row.source_name)
      ])
    );
    this.syncAdmittedNetworkHosts();
  }

  /** The user-editable view of host configuration for the plugin page and chat tool.
   *  `modelTimeoutMs` is fixed in code and deliberately not part of this view. */
  hostSettingsView() {
    const c = this.settings.configuration;
    return {
      ffmpeg: c.ffmpeg ?? '',
      ffprobe: c.ffprobe ?? '',
      videoOrientation: this.videoOrientation(),
      networkHosts: [...this.extraNetworkHosts.keys()],
      cdnHosts: Array.from(this.extraNetworkHosts, ([host, sourceName]) => ({ host, sourceName }))
    };
  }

  /** The canvas a video is drawn on when a plan follows the host setting. */
  videoOrientation(): KnowledgeVideoOrientation {
    return this.settings.configuration.videoOrientation === 'portrait' ? 'portrait' : 'landscape';
  }

  /**
   * The canvas one plan's video is drawn on: the plan's own choice, or the
   * host setting when the plan follows it. An unknown plan value follows too.
   */
  videoOrientationFor(plan: { orientation?: string }): KnowledgeVideoOrientation {
    const chosen = plan.orientation;
    return chosen === 'landscape' || chosen === 'portrait' ? chosen : this.videoOrientation();
  }

  async changeCdnHost(body: unknown) {
    const store = this.settingsStore;
    if (!store) throw new KnowledgeSubscriptionError('本机不支持在线配置。', 501);
    const parsed = z
      .strictObject({
        action: z.enum(['add', 'remove']),
        host: z.string().trim().toLowerCase().refine(isPublicHost)
      })
      .safeParse(body);
    if (!parsed.success) throw new KnowledgeSubscriptionError('请填写有效的公网主机名。', 400);
    const { action, host } = parsed.data;
    return store.coordinate(cdnSettingsLock, async () => {
      if (action === 'add') {
        if (this.networkHosts.includes(host))
          throw new KnowledgeSubscriptionError('该域名已放行。', 409);
        if (this.extraNetworkHosts.size >= hostNetworkHostLimit)
          throw new KnowledgeSubscriptionError('额外放行的域名最多可添加 64 个。', 409);
        await store.transaction([insertCdn(host, null)]);
      } else {
        await store.query(`DELETE FROM ${cdnTable} WHERE host=?`, [host]);
      }
      await this.refreshCdnHosts();
      return this.hostSettingsView();
    });
  }

  /**
   * The FFmpeg/FFprobe paths in effect right now, or `undefined` when video is
   * not available. This is the only source the render path may consult: the
   * values are re-read from the live settings on every call, so clearing the
   * paths on the plugin page takes effect immediately without a restart, and
   * the saved paths must still point at real files.
   */
  async videoPaths(): Promise<{ ffmpeg: string; ffprobe: string } | undefined> {
    const ffmpeg = this.settings.configuration.ffmpeg ?? '';
    const ffprobe = this.settings.configuration.ffprobe ?? '';
    if (
      !ffmpeg ||
      !ffprobe ||
      !hostPathPattern.test(ffmpeg) ||
      !hostPathPattern.test(ffprobe) ||
      !(await executablePresent(ffmpeg)) ||
      !(await executablePresent(ffprobe))
    )
      return undefined;
    return { ffmpeg, ffprobe };
  }

  /** Validate and apply page/chat edits. Values are validated first, then
   *  persisted, then applied in place so running registrations observe them. */
  async applyHostSettings(body: unknown) {
    const store = this.settingsStore;
    if (!store) throw new KnowledgeSubscriptionError('本机不支持在线配置。', 501);
    const fields = z
      .strictObject({
        ffmpeg: z.string().trim().max(4096),
        ffprobe: z.string().trim().max(4096),
        // Absent keeps the saved canvas: a chat that only moves the FFmpeg
        // paths must not reset the orientation the page chose.
        videoOrientation: z.enum(['landscape', 'portrait']).optional(),
        // Each entry is a hostname, or a hostname with the custom source it
        // belongs to so the page can keep showing "来自来源：…" after a chat save.
        networkHosts: z
          .array(
            z.union([
              z.string().trim().toLowerCase().max(253),
              z.strictObject({
                host: z.string().trim().toLowerCase().max(253),
                sourceName: z.string().trim().min(1).max(100).optional()
              })
            ])
          )
          .max(hostNetworkHostLimit)
          .optional()
      })
      .safeParse(body);
    if (!fields.success)
      throw new KnowledgeSubscriptionError('请检查 FFmpeg 路径和域名列表。', 400);
    const { ffmpeg, ffprobe } = fields.data;
    const networkHosts = (fields.data.networkHosts ?? []).map((entry) =>
      typeof entry === 'string' ? { host: entry, sourceName: undefined } : entry
    );
    for (const [label, value] of [
      ['ffmpeg', ffmpeg],
      ['ffprobe', ffprobe]
    ] as const) {
      if (value && !hostPathPattern.test(value))
        throw new KnowledgeSubscriptionError(`请提供 ${label} 的绝对路径，或留空表示不启用。`, 400);
    }
    for (const { host } of networkHosts)
      if (!isPublicHost(host))
        throw new KnowledgeSubscriptionError(
          '域名列表里包含无效项，请只填写公网主机名（不带 https:// 和路径）。',
          400
        );
    // ffmpeg and ffprobe are a pair: both set, or both empty. Saving one half
    // would leave a configuration the page shows as filled in but which can
    // never render, so each direction is refused by naming the missing half.
    if (Boolean(ffmpeg) !== Boolean(ffprobe))
      throw new KnowledgeSubscriptionError(
        ffmpeg
          ? '只填写了 ffmpeg，还需要同时填写 ffprobe 的绝对路径；两项都留空表示不启用视频。'
          : '只填写了 ffprobe，还需要同时填写 ffmpeg 的绝对路径；两项都留空表示不启用视频。',
        400
      );
    // A path that does not point at a real file is refused at save time, so the
    // page never shows a configuration that rendering cannot use.
    for (const [label, value] of [
      ['ffmpeg', ffmpeg],
      ['ffprobe', ffprobe]
    ] as const)
      if (value && !(await executablePresent(value)))
        throw new KnowledgeSubscriptionError(
          `${label} 路径指向的文件不存在，请检查：${value}`,
          400
        );
    const statements = [
      { sql: 'DELETE FROM knowledge_subscription_host_settings WHERE key=?', params: ['ffmpeg'] },
      { sql: 'DELETE FROM knowledge_subscription_host_settings WHERE key=?', params: ['ffprobe'] },
      ...(ffmpeg
        ? [
            {
              sql: 'INSERT INTO knowledge_subscription_host_settings(key,value) VALUES(?,?)',
              params: ['ffmpeg', ffmpeg] as (string | null)[]
            }
          ]
        : []),
      ...(ffprobe
        ? [
            {
              sql: 'INSERT INTO knowledge_subscription_host_settings(key,value) VALUES(?,?)',
              params: ['ffprobe', ffprobe] as (string | null)[]
            }
          ]
        : []),
      ...(fields.data.videoOrientation
        ? [
            {
              sql: 'INSERT INTO knowledge_subscription_host_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
              params: ['videoOrientation', fields.data.videoOrientation]
            }
          ]
        : []),
      ...(fields.data.networkHosts
        ? [
            {
              sql: `DELETE FROM ${cdnTable} WHERE host NOT IN (SELECT value FROM json_each(?))`,
              params: [JSON.stringify(networkHosts.map(({ host }) => host))]
            },
            ...[...new Map(networkHosts.map((entry) => [entry.host, entry])).values()].map(
              ({ host, sourceName }) =>
                // An entry already recorded with its source keeps it; a new or
                // unattributed host takes the source named with this save.
                sourceName ? upsertCdnWithSource(host, sourceName) : insertCdn(host, null)
            )
          ]
        : [])
    ];
    return store.coordinate(cdnSettingsLock, async () => {
      await store.transaction(statements);
      this.settings.configuration.ffmpeg = ffmpeg;
      this.settings.configuration.ffprobe = ffprobe;
      if (fields.data.videoOrientation)
        this.settings.configuration.videoOrientation = fields.data.videoOrientation;
      await this.refreshCdnHosts();
      return this.hostSettingsView();
    });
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
    // The worker receives only a generic failure. Keep network diagnostics on the host.
    let addressDenied = false;
    try {
      const result = await previewKnowledgeSource({
        listing,
        interpreter: import.meta.resolve('pyodide'),
        signal,
        host: {
          call(operation: string, value: unknown) {
            if (operation !== 'network.request') throw Error('knowledge_preview_network_only');
            return reader(value).catch((error: unknown) => {
              if (
                error instanceof WebSearchError &&
                (error.reason === 'ssrf_blocked' || error.reason === 'dns_unavailable')
              )
                addressDenied = true;
              throw error;
            });
          }
        }
      });
      if (result.reason === 'listing')
        throw new KnowledgeSubscriptionError(
          addressDenied
            ? '无法确认来源使用公网地址。请检查网址、系统代理和 DNS 设置后重试。'
            : '无法读取这个栏目或订阅地址，请检查网址和网站访问状态。',
          422
        );
      const parsed = knowledgeSourcePreview.safeParse({
        listing,
        articles: result.articles,
        imageHosts: result.imageHosts
      });
      if (parsed.success) {
        const admitted = new Set([...this.networkHosts, new URL(listing).hostname]);
        const imageHosts = (parsed.data.imageHosts ?? []).filter(
          (host) => isPublicHost(host) && !admitted.has(host)
        );
        return {
          listing,
          articles: parsed.data.articles,
          ...(imageHosts.length && { imageHosts })
        };
      }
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

/** The plan this run is bound to, from the composition sealed for it; absent without one. */
export function knowledgePlanOf(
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
  return plan;
}

// Use the owner-validated snapshot sealed for this run, even after the plan is edited.
export function knowledgeBriefArguments(
  args: Record<string, unknown>,
  composition: Parameters<typeof knowledgePlanOf>[0]
) {
  const plan = knowledgePlanOf(composition);
  if (!plan) return args;
  // Sources are the plan's: the person chose them when saving it. The window
  // is theirs to change in the moment, so a number of days the request itself
  // names wins over the plan's.
  const said = subscriptionPlanDays.safeParse(args.days);
  return {
    ...args,
    sources: plan.sources,
    days: said.success ? said.data : plan.days,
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
  'knowledge.sources.update': '修改订阅来源',
  'knowledge.sources.remove': '删除订阅来源',
  'knowledge.plans.remove': '删除订阅方案',
  'knowledge.speech.get': '查看配音设置',
  'knowledge.speech.save': '保存配音设置',
  'knowledge.speech.verify': '验证配音',
  'knowledge.speech.voice.remove': '删除音色',
  'knowledge.config.get': '查看本机运行配置',
  'knowledge.config.save': '保存本机运行配置'
} as const;

export function knowledgeTools(
  options: ProducerToolContext,
  networkHosts: () => string[],
  directory: () => KnowledgeSubscriptionPlans,
  /** The canvas a plan's video is drawn on; absent, every video is landscape. */
  videoOrientation?: (plan: { orientation?: string }) => Promise<KnowledgeVideoOrientation>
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
          ]),
          description: z.string(),
          inputSchema: z.record(z.string(), z.unknown())
        })
      )
    })
    .parse(JSON.parse(new TextDecoder().decode(file.content)));
  return options.register(
    'engine/host-adapter.mjs',
    catalog.tools.map((tool) => ({
      id: tool.name,
      description: tool.description,
      schema: z.fromJSONSchema(tool.inputSchema) as z.ZodObject,
      sideEffect: ['knowledge.plans.list', 'knowledge.config.get'].includes(tool.name)
        ? 'none'
        : 'external-unknown',
      display: {
        provider: '知识订阅',
        operation: operationLabels[tool.name]
      },
      resources: 'host',
      readOnlyBrowser: () => true,
      // Brief and video share the merged host list: built-in listings, image
      // CDNs from the shared list and listing hosts of the selected sources.
      ...(tool.name === 'knowledge.brief' || tool.name === 'knowledge.video'
        ? {
            networkHosts: networkHosts(),
            prepare: async (args: Record<string, unknown>, run: RunRecord, actor: LocalActor) => {
              const effective = knowledgeBriefArguments(args, run.binding?.pluginComposition);
              const names = z.array(z.string()).optional().parse(effective.sources);
              const customSources = names
                ? await directory().selectedCustomSources(actor, names)
                : [];
              const hosts = [
                ...new Set([
                  ...networkHosts(),
                  ...customSources.map((source) => new URL(source.listing).hostname)
                ])
              ];
              if (tool.name === 'knowledge.video') {
                // The canvas is the person's to change in the moment: a format
                // the request itself names wins. Otherwise the plan this run
                // is bound to decides, and a plan that follows the host takes
                // the host setting.
                const said = z.enum(['landscape', 'portrait']).safeParse(args.orientation);
                const plan = knowledgePlanOf(run.binding?.pluginComposition);
                return {
                  arguments: {
                    orientation: said.success
                      ? said.data
                      : plan
                        ? ((await videoOrientation?.(plan)) ?? 'landscape')
                        : ((await videoOrientation?.({})) ?? 'landscape')
                  },
                  networkHosts: hosts
                };
              }
              return {
                arguments: customSources.length ? { ...effective, customSources } : effective,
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
                    'video.availability',
                    'video.render',
                    'ids.allocate',
                    // Pending image top-up: the video pass re-downloads brief
                    // candidates the brief pass deferred for budget reasons.
                    'network.request'
                  ])
            ]
    }))
  );
}

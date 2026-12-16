/**
 * Fixed browser tool whitelist (WP05, design §8.1) — exactly these tools
 * exist, exactly these schemas accept input. There is no evaluate, no raw
 * selector, no host path, no arbitrary URL list: the model submits business
 * parameters (URLs, targets, actions, budgets) and the service injects all
 * authority context (§8). Anything else is structurally rejected.
 *
 * Owned here by the browser builtin module; the driver and the service stay
 * in `@keeco/browser-use`, which the module composes.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BrowserNetworkPolicy, isPublicHost } from '@keeco/contracts';
import type { BrowserUseService, RunContext } from '@keeco/browser-use';
import type { InteractionScope } from '@keeco/interaction-runtime';
import type { ObservationPart } from '@keeco/interaction-contracts';

/** Model-facing part summary — bounded fields, per-mode, nothing raw. */
function partSummary(part: ObservationPart): Record<string, unknown> {
  switch (part.mode) {
    case 'dom':
      return {
        mode: 'dom',
        frameRef: part.frameRef,
        ...(part.url ? { origin: safeOrigin(part.url) } : {}),
        nodes: part.nodes,
        truncated: part.truncated
      };
    case 'ax':
      return { mode: 'ax', nodes: part.nodes, truncated: part.truncated };
    case 'image':
      return {
        mode: 'image',
        frameRef: part.frameRef,
        attachmentRef: part.attachmentRef,
        byteSize: part.byteSize
      };
  }
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * WP13 step 4 observation dedupe — MODEL path only; HTTP observation
 * surfaces keep full fidelity. A consecutive observation whose model-visible
 * projection (request + revision + part content, per-observation refs
 * excluded) is identical collapses into a compact `unchanged` receipt: the
 * model keeps quoting the last full observation's refs, which stay valid
 * because an unchanged surface never bumps the revision and the target
 * registry now reuses refs verbatim (no churn, no eviction pressure).
 * Screenshots never dedupe — every capture is a fresh attachment.
 */
const OBSERVE_DEDUPE_MAX = 256;

interface ObserveDedupeEntry {
  readonly digest: string;
  readonly observationId: string;
}

/** One node minus the fields re-minted per observation. */
function nodeProjection(node: Record<string, unknown>): Record<string, unknown> {
  const { ref: _ref, parentRef: _parentRef, ...rest } = node;
  return rest;
}

/** Part content the model actually reads; null when the part is not comparable. */
function partProjection(part: ObservationPart): Record<string, unknown> | null {
  switch (part.mode) {
    case 'dom':
      return {
        mode: 'dom',
        frameRef: part.frameRef,
        ...(part.url !== undefined ? { url: part.url } : {}),
        nodes: part.nodes.map((node) => nodeProjection(node as unknown as Record<string, unknown>)),
        truncated: part.truncated,
        ...(part.continuation?.remainingHint !== undefined
          ? { remainingHint: part.continuation.remainingHint }
          : {})
      };
    case 'ax':
      return {
        mode: 'ax',
        nodes: part.nodes.map((node) => nodeProjection(node as unknown as Record<string, unknown>)),
        truncated: part.truncated,
        ...(part.continuation?.remainingHint !== undefined
          ? { remainingHint: part.continuation.remainingHint }
          : {})
      };
    case 'image':
      return null;
  }
}

/** Null when the observation contains an image part (never deduped). */
function observeDigest(input: {
  request: unknown;
  revision: number;
  parts: readonly ObservationPart[];
}): string | null {
  const projections = input.parts.map(partProjection);
  if (projections.some((projection) => projection === null)) return null;
  return createHash('sha256')
    .update(
      JSON.stringify({ request: input.request, revision: input.revision, parts: projections })
    )
    .digest('hex');
}

/** Side-effect classification the tool bridge consumes. */
export type ToolSideEffect = 'read' | 'write';

export interface BrowserToolSpec {
  readonly id: string;
  readonly description: string;
  readonly sideEffect: ToolSideEffect;
  readonly activity?: import('@keeco/contracts').SessionActivityAction;
  readonly schema: Record<string, unknown>;
}

/**
 * JSON Schema for an action's `target` — the exact quotation rule the server
 * enforces (observedTargetSchema): all three fields come verbatim from one
 * prior observation result. The 2026-10-15 real-model run showed a model
 * cannot guess this: the action parameter must carry the union below or the
 * model invents `{type, value}` shapes the server must reject.
 */
const actionTargetJsonSchema = {
  type: 'object',
  description: '目标引用：三个字段都逐字来自最近一次观察结果',
  properties: {
    observationId: { type: 'string', description: '观察结果的 observationId' },
    targetRef: { type: 'string', description: '观察结果中目标节点的 ref' },
    revision: { type: 'integer', description: '观察结果的 revision' }
  },
  required: ['observationId', 'targetRef', 'revision'],
  additionalProperties: false
} as const;

/** JSON Schema mirroring semanticActionSchema — the model-facing contract. */
const semanticActionJsonSchema = {
  type: 'object',
  description:
    'JSON 对象，不是编码后的 JSON 字符串。按 kind 选择一种，target 必须整体引用最近一次观察；页面变化后先重新观察。示例 action: {"kind":"activate","target":{"observationId":"观察 ID","targetRef":"节点 ref","revision":1}}',
  oneOf: [
    {
      type: 'object',
      description: '切换到 browser.tabs 列出的页面，与用户共享同一当前页。',
      properties: { kind: { enum: ['switch_page'] }, target: actionTargetJsonSchema },
      required: ['kind', 'target'],
      additionalProperties: false
    },
    {
      type: 'object',
      description: '处理当前页原生对话框，target 取自 browser.tabs 的 dialog.target。',
      properties: {
        kind: { enum: ['respond_dialog'] },
        target: actionTargetJsonSchema,
        decision: { enum: ['accept', 'dismiss'] },
        promptText: { type: 'string', maxLength: 20000 }
      },
      required: ['kind', 'target', 'decision'],
      additionalProperties: false
    },
    {
      type: 'object',
      description: '点击/激活目标',
      properties: { kind: { type: 'string', enum: ['activate'] }, target: actionTargetJsonSchema },
      required: ['kind', 'target'],
      additionalProperties: false
    },
    {
      type: 'object',
      description: '向目标输入文本',
      properties: {
        kind: { type: 'string', enum: ['set_text'] },
        target: actionTargetJsonSchema,
        text: { type: 'string', description: '要输入的文本（≤20000 码点）' },
        mode: {
          type: 'string',
          enum: ['replace', 'append'],
          description: 'replace 覆盖，append 追加'
        }
      },
      required: ['kind', 'target', 'text', 'mode'],
      additionalProperties: false
    },
    {
      type: 'object',
      description: '在列表/下拉目标中选择选项值',
      properties: {
        kind: { type: 'string', enum: ['select'] },
        target: actionTargetJsonSchema,
        values: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64 }
      },
      required: ['kind', 'target', 'values'],
      additionalProperties: false
    },
    {
      type: 'object',
      description: '按逻辑像素滚动目标',
      properties: {
        kind: { type: 'string', enum: ['scroll'] },
        target: actionTargetJsonSchema,
        axis: { type: 'string', enum: ['x', 'y'] },
        delta: { type: 'number', description: '逻辑像素位移，可为负' }
      },
      required: ['kind', 'target', 'axis', 'delta'],
      additionalProperties: false
    },
    {
      type: 'object',
      description: '对目标按键或组合键',
      properties: {
        kind: { type: 'string', enum: ['key'] },
        target: actionTargetJsonSchema,
        keys: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 8,
          description: '键名或 Modifier+Key 组合，如 ["Enter"]、["Ctrl+A"]'
        }
      },
      required: ['kind', 'target', 'keys'],
      additionalProperties: false
    },
    {
      type: 'object',
      description: '按帧截图坐标点击（坐标必须来自该帧捕获与变换）',
      properties: {
        kind: { type: 'string', enum: ['pointer'] },
        target: actionTargetJsonSchema,
        frameRef: { type: 'string', description: '图像观察部分的 frameRef' },
        transformRevision: {
          type: 'integer',
          description: '图像观察部分的 transform.transformRevision'
        },
        x: { type: 'number' },
        y: { type: 'number' },
        action: { type: 'string', enum: ['click', 'double_click'] }
      },
      required: ['kind', 'target', 'frameRef', 'transformRevision', 'x', 'y', 'action'],
      additionalProperties: false
    },
    {
      type: 'object',
      description: '在同一帧捕获内按坐标拖拽',
      properties: {
        kind: { type: 'string', enum: ['drag'] },
        target: actionTargetJsonSchema,
        frameRef: { type: 'string' },
        transformRevision: { type: 'integer' },
        from: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
          additionalProperties: false
        },
        to: {
          type: 'object',
          properties: { x: { type: 'number' }, y: { type: 'number' } },
          required: ['x', 'y'],
          additionalProperties: false
        }
      },
      required: ['kind', 'target', 'frameRef', 'transformRevision', 'from', 'to'],
      additionalProperties: false
    }
  ]
} as const;

/** The whitelist itself — additions are deliberate, reviewed events. */
export const BROWSER_TOOL_WHITELIST: readonly BrowserToolSpec[] = [
  {
    id: 'browser.open',
    activity: 'webOpen',
    description:
      '打开网页，进行网络搜索并核实公开来源的最新信息，例如今天的新闻、实时资讯或官方公告（web search, latest news）。只需核对公开搜索结果、标题或公告摘要时优先用 temporary=true，读取首屏后自动释放，不切换当前标签。需要交互、继续用 browser.read 读取正文和来源链接或向用户展示页面时，正常打开并保留标签。按日期查资讯时核对发布时间，区分当天发布和首页推荐。默认隔离启动，URL 经出口策略检查；attachRef 仅用于宿主登记的浏览器，连接后只操作新建标签页。',
    sideEffect: 'write',
    schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要打开的 http(s) URL' },
        temporary: {
          type: 'boolean',
          description:
            '临时读取公开网址的首个 DOM 摘要，自动关闭，无后续操作引用。须提供 url，不指定 attachRef 或 providerId。'
        },
        attachRef: {
          type: 'string',
          description: '宿主登记的 attach 端点引用（仅操作员在配置中登记的 ref；未登记则拒绝）'
        },
        providerId: {
          type: 'string',
          pattern: '^[a-z][a-z0-9-]{0,63}$',
          description:
            'provider 别名：省略用本机默认驱动；填写远程节点配对时授权的别名则在远程节点上执行（未登记别名会被拒绝）'
        },
        modes: { type: 'array', items: { type: 'string', enum: ['dom', 'image'] } }
      },
      required: [],
      additionalProperties: false
    }
  },
  {
    id: 'browser.tabs',
    description:
      '列举当前资源已打开的标签页（targetRef、URL、标题），返回当前页标志、可切换的 target 及待处理的 dialog。使用 browser.act 的 switch_page 或 respond_dialog。',
    sideEffect: 'read',
    schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    id: 'browser.observe',
    activity: 'webRead',
    description:
      '观察当前页面：DOM/AX 摘要（有界、显式截断）与可选截图（附件引用）。返回可操作 targetRef 与 revision。连续观察与上次内容完全一致时返回 unchanged:true 和空 parts——继续引用 unchangedSince 指向那次观察的 targetRef/revision 即可，页面变化后仍需重新观察。',
    sideEffect: 'read',
    schema: {
      type: 'object',
      properties: {
        modes: { type: 'array', items: { type: 'string', enum: ['dom', 'ax', 'image'] } },
        textBudgetBytes: { type: 'integer', minimum: 256, maximum: 32768 },
        imageLongEdgePx: { type: 'integer', minimum: 64, maximum: 1600 },
        fresh: {
          type: 'boolean',
          description: '返回完整观察，供语义契约逐步核验；不复用去重摘要。'
        }
      },
      additionalProperties: false
    }
  },
  {
    id: 'browser.act',
    description:
      '在网页中点击、填写表单和选择选项，完成浏览器页面自动化。Browser automation and web form filling (RPA): click, type and select on the observed page. 执行单个语义动作，action 按 kind 判别（activate/set_text/select/scroll/key/pointer/drag/switch_page/respond_dialog），其完整形状见 action 参数的 schema。target 三字段（observationId/targetRef/revision）逐字引用最近一次观察结果；页面变化后需重新观察。',
    sideEffect: 'write',
    schema: {
      type: 'object',
      properties: {
        // An opaque idempotency key only: the operation ledger dedupes on its
        // exact text and never parses a UUID version out of it.
        invocationId: {
          type: 'string',
          description:
            '调用方幂等键：一个 UUID，例如 3f2504e0-4f89-41d3-9a0c-0305e82c3301。每个新动作新建一个；重试同一个动作时复用原值。'
        },
        action: semanticActionJsonSchema
      },
      required: ['invocationId', 'action'],
      additionalProperties: false
    }
  },
  {
    id: 'browser.wait',
    description:
      '等待明确的页面条件（导航提交/网络安静/目标可见/消失等），有界超时，不做无限 sleep。',
    sideEffect: 'read',
    schema: {
      type: 'object',
      properties: {
        condition: {
          type: 'string',
          enum: [
            'navigation_committed',
            'network_quiet',
            'target_visible',
            'target_gone',
            'value_changed',
            'download_finished'
          ]
        },
        target: {
          type: 'object',
          description:
            'target_visible/target_gone/value_changed 的判定目标；三个字段逐字引用最近一次 browser.observe 返回的对应值。',
          properties: {
            observationId: { type: 'string' },
            targetRef: { type: 'string' },
            revision: { type: 'number' }
          },
          required: ['observationId', 'targetRef', 'revision'],
          additionalProperties: false
        },
        previousValue: {
          type: 'string',
          maxLength: 20000,
          description: 'value_changed 的已知原值；省略时以开始等待时的值为准。'
        },
        timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 }
      },
      required: ['condition', 'timeoutMs'],
      additionalProperties: false
    }
  },
  {
    id: 'browser.read',
    activity: 'webRead',
    description:
      '读取当前网页的标题 title、地址 url、正文、链接和页面标注的时间（有界 ARIA 快照）。标题可为空；旧远程提供方缺少标题时用 browser.tabs 查看当前页元数据，无需重新打开页面或改用截图。回答“今天发布”等有日期范围的问题时，以每条报道的发布时间为准，并附原文链接。页面顶部的当前日期不能证明条目发布于当天；可见条目均较早时，继续查有逐条时间的实时快讯，或明确列为上一日的最新报道。',
    sideEffect: 'read',
    schema: {
      type: 'object',
      properties: { budgetChars: { type: 'integer', minimum: 1000, maximum: 24000 } },
      additionalProperties: false
    }
  },
  {
    id: 'browser.files',
    description: '收集已完成的下载（暂存→摘要→属主附件）。未完成的下载不会误报为产物。',
    sideEffect: 'write',
    schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    id: 'browser.upload',
    description: '把已授权附件上传到页面文件输入框；只接受附件引用，不接受宿主路径。',
    sideEffect: 'write',
    schema: {
      type: 'object',
      properties: {
        attachmentId: { type: 'string', description: '已授权附件的引用 ID。' },
        targetRef: {
          type: 'string',
          description: '页面文件输入框的引用，逐字引用最近一次 browser.observe 的结果。'
        },
        observationRevision: {
          type: 'integer',
          minimum: 1,
          description: 'targetRef 所属那次观察返回的 revision。'
        }
      },
      required: ['attachmentId', 'targetRef', 'observationRevision'],
      additionalProperties: false
    }
  },
  {
    id: 'browser.diagnostics',
    description: '资源范围内的 console 摘要与网络请求元数据（无请求/响应正文、无凭据）。',
    sideEffect: 'read',
    schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    id: 'browser.close',
    description:
      '停止并关闭资源：先写墓碑、撤销租约，再清理。隔离资源清理浏览器进程/profile；attach 资源只关闭本资源的标签页并断开连接，绝不关闭原浏览器。清理失败如实上报残留。',
    sideEffect: 'write',
    schema: {
      type: 'object',
      properties: { reason: { type: 'string', maxLength: 200 } },
      additionalProperties: false
    }
  }
] as const;

const urlSchema = z.string().url().max(2_048);
const publicNetwork = new BrowserNetworkPolicy();
function publicUrl(value: string | undefined): string | undefined {
  const url = value && URL.parse(value);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    !isPublicHost(url.hostname) ||
    /\.(?:local|internal|lan|localhost|home\.arpa)$/i.test(url.hostname) ||
    !publicNetwork.check(url.href).allowed
  )
    return undefined;
  for (const key of url.searchParams.keys())
    if (
      /(?:^|[-_])(?:token|password|secret|authorization|api[-_]?key|signature|credential|auth)$/i.test(
        key
      )
    )
      return undefined;
  url.hash = '';
  return url.href;
}
function temporaryPartSummary(part: ObservationPart) {
  if (part.mode !== 'dom' || (part.url && !publicUrl(part.url))) return [];
  const nodes = part.nodes.flatMap(({ role, name, nameTruncated, href, sensitive }) => {
    if (!name || sensitive) return [];
    const link = publicUrl(href);
    if (href && !link) return [];
    return [
      { role, name, ...(nameTruncated ? { nameTruncated } : {}), ...(link ? { href: link } : {}) }
    ];
  });
  return [
    {
      mode: part.mode,
      origin: part.url ? safeOrigin(part.url) : null,
      truncated: part.truncated,
      nodes
    }
  ];
}
const resourceIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

/** The per-call execution context every tool handler receives. */
export interface BrowserToolContext {
  readonly scope: InteractionScope;
  readonly run: RunContext;
  readonly resourceId?: string;
  readonly signal?: AbortSignal;
}

export type ToolInvoke = (
  id: string,
  args: Record<string, unknown>,
  context: BrowserToolContext
) => Promise<
  Record<string, unknown> & {
    dispatchRefused?: true;
    error?: { code: string; message: string; recovery: string };
  }
>;

/** Bind the whitelist to a service — the only execution path for these tools. */
export function createBrowserUseToolAccess(service: BrowserUseService): ToolInvoke {
  /** Per (run, resource) last model-visible observation — see observeDigest. */
  const observeDedupe = new Map<string, ObserveDedupeEntry>();
  return async (id, args, context) => {
    switch (id) {
      case 'browser.open': {
        const url = args['url'] === undefined ? undefined : urlSchema.parse(args['url']);
        const temporary = z.boolean().optional().parse(args['temporary']);
        if (temporary && !publicUrl(url))
          return {
            opened: false,
            dispatchRefused: true,
            error: {
              code: 'invalid_request',
              message: 'Temporary pages require a public HTTP(S) URL without credentials.',
              recovery: 'reconfigure'
            }
          };
        const attachRef =
          args['attachRef'] === undefined
            ? undefined
            : z
                .string()
                .regex(/^[a-z][a-z0-9-]{0,63}$/)
                .parse(args['attachRef']);
        const providerId =
          args['providerId'] === undefined
            ? undefined
            : z
                .string()
                .regex(/^[a-z][a-z0-9-]{0,63}$/)
                .parse(args['providerId']);
        const result = await service.open({
          scope: context.scope,
          context: context.run,
          ...(temporary ? { temporary } : {}),
          ...(temporary && context.signal ? { signal: context.signal } : {}),
          ...(url === undefined ? {} : { url }),
          ...(attachRef === undefined ? {} : { attachRef }),
          ...(providerId === undefined ? {} : { providerId })
        });
        if (!result.opened) return result;
        if (result.closed)
          return {
            opened: true,
            closed: true,
            temporary: true,
            navigation: { url: publicUrl(result.navigation?.url) ?? null },
            observation: {
              truncated: result.observation.truncated,
              parts: result.observation.parts.flatMap(temporaryPartSummary)
            }
          };
        return {
          opened: true,
          resourceId: result.resourceId,
          navigation: result.navigation,
          observation: {
            observationId: result.observation.observationId,
            revision: result.observation.revision,
            truncated: result.observation.truncated,
            parts: result.observation.parts.map(partSummary)
          }
        };
      }
      case 'browser.tabs': {
        requireResource(context.resourceId);
        const result = await service.tabs({
          context: context.run,
          resourceId: context.resourceId!
        });
        if ('error' in result) return { error: result.error };
        return { tabs: result.tabs };
      }
      case 'browser.observe': {
        requireResource(context.resourceId);
        const request = args['modes']
          ? {
              modes: args['modes'],
              textBudgetBytes: args['textBudgetBytes'],
              ...(typeof args['imageLongEdgePx'] === 'number'
                ? { imageLongEdgePx: args['imageLongEdgePx'] }
                : {})
            }
          : { modes: ['dom'] };
        const result = await service.observe({
          context: context.run,
          resourceId: context.resourceId!,
          request
        });
        if ('error' in result) return { error: result.error };
        const observation = result.observation;
        const key = `${context.run.runId}:${context.resourceId}`;
        const digest = observeDigest({
          request,
          revision: observation.revision,
          parts: observation.parts
        });
        if (digest === null) {
          // A screenshot observation is never comparable to a text one.
          observeDedupe.delete(key);
        } else {
          const stored = observeDedupe.get(key);
          if (args['fresh'] !== true && stored !== undefined && stored.digest === digest) {
            // Refresh recency, keep pointing at the last FULL observation.
            observeDedupe.delete(key);
            observeDedupe.set(key, stored);
            return {
              observationId: observation.observationId,
              revision: observation.revision,
              truncated: observation.truncated,
              unchanged: true,
              unchangedSince: stored.observationId,
              parts: []
            };
          }
          observeDedupe.delete(key);
          if (observeDedupe.size >= OBSERVE_DEDUPE_MAX) {
            const oldest = observeDedupe.keys().next().value;
            if (oldest !== undefined) observeDedupe.delete(oldest);
          }
          observeDedupe.set(key, { digest, observationId: observation.observationId });
        }
        return {
          observationId: observation.observationId,
          revision: observation.revision,
          truncated: observation.truncated,
          parts: observation.parts.map(partSummary)
        };
      }
      case 'browser.act': {
        requireResource(context.resourceId);
        const result = await service.act({
          context: context.run,
          resourceId: context.resourceId!,
          invocationId: z.string().uuid().parse(args['invocationId']),
          action: args['action']
        });
        if ('error' in result) return { error: result.error };
        return {
          receipt: result.receipt,
          ...(result.withheld ? { withheld: true as const } : {})
        };
      }
      case 'browser.wait': {
        requireResource(context.resourceId);
        const result = await service.wait({
          context: context.run,
          resourceId: context.resourceId!,
          request: { ...args }
        });
        if ('error' in result) return { error: result.error };
        return { outcome: result.outcome, condition: result.condition };
      }
      case 'browser.read': {
        requireResource(context.resourceId);
        const result = await service.read({
          context: context.run,
          resourceId: context.resourceId!,
          ...(typeof args['budgetChars'] === 'number' ? { budgetChars: args['budgetChars'] } : {})
        });
        if ('error' in result) return { error: result.error };
        return { text: result.text, truncated: result.truncated, revision: result.revision };
      }
      case 'browser.files': {
        requireResource(context.resourceId);
        const result = await service.files({
          context: context.run,
          resourceId: context.resourceId!
        });
        if ('error' in result) return { error: result.error };
        return {
          deliveries: result.deliveries.map((delivery) =>
            delivery.outcome === 'delivered'
              ? {
                  outcome: 'delivered',
                  attachmentId: delivery.attachmentId,
                  filename: delivery.filename,
                  digest: delivery.digest,
                  byteSize: delivery.byteSize
                }
              : delivery.outcome === 'pending'
                ? { outcome: 'pending' }
                : { outcome: 'refused', error: delivery.error }
          )
        };
      }
      case 'browser.upload': {
        requireResource(context.resourceId);
        const result = await service.upload({
          context: context.run,
          resourceId: context.resourceId!,
          attachmentId: z.string().uuid().parse(args['attachmentId']),
          targetRef: z.string().min(1).max(256).parse(args['targetRef']),
          observationRevision: z.number().int().positive().parse(args['observationRevision'])
        });
        if ('error' in result) return { error: result.error };
        return { uploaded: true };
      }
      case 'browser.diagnostics': {
        requireResource(context.resourceId);
        const result = await service.diagnostics({
          context: context.run,
          resourceId: context.resourceId!
        });
        if ('error' in result) return { error: result.error };
        return result;
      }
      case 'browser.close': {
        requireResource(context.resourceId);
        const result = await service.stop({
          resourceId: context.resourceId!,
          reason: typeof args['reason'] === 'string' ? args['reason'].slice(0, 200) : 'model_stop'
        });
        if ('error' in result) return { error: result.error };
        return {
          inFlight: result.stop.inFlight,
          closed: result.close.closed,
          leftovers: result.close.leftovers
        };
      }
      default:
        throw new Error(`tool_not_in_whitelist:${id}`);
    }
  };
}

function requireResource(resourceId: string | undefined): string {
  if (!resourceId) throw new Error('browser_resource_required: open a browser resource first');
  return resourceIdSchema.parse(resourceId);
}

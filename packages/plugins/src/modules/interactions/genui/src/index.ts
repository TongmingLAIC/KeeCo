import { Service, type Context, type Plugin } from '@keeco/cordis';
import { surfaceComponentSchema, type SurfaceComponent } from '@keeco/contracts';
import { z } from 'zod';
import { GenuiSurfaces } from './surfaces.js';
import { userPromptJsonl } from './user-prompt.js';
import { GenuiInteractions } from './interactions.js';
export * from './interactions.js';
export * from './surfaces.js';
export * from './surface-handlers.js';
export * from './sql-store.js';
export * from './memory.js';
export * from './sqlite.js';
export * from './a2ui.js';
export * from './user-prompt.js';

export type GenuiSurfacePort = Pick<GenuiSurfaces, 'publish' | 'get' | 'act' | 'recoverPending'>;

/** Protocol keys and semantic versions identify contracts, never data entities. */
export const genuiRequestSchema = z.strictObject({
  protocol: z.string().regex(/^[a-z][a-z0-9.-]{0,99}$/),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  data: z.record(z.string(), z.unknown())
});
export type GenuiRequest = z.infer<typeof genuiRequestSchema>;
export interface GenuiDescriptor {
  /** Permission requests can only originate from the trusted execution owner. */
  generation?: 'model' | 'host-only';
  protocol: string;
  version: string;
  title: string;
  description: string;
  source: string;
  tags: string[];
  inputSchema: Record<string, unknown>;
  guidance: string;
  interaction: 'external-navigation' | 'session-action';
  example: GenuiRequest;
}
export interface GenuiProtocol {
  descriptor: GenuiDescriptor;
  /** Only trusted host plugins may contribute compilers; model data is never code. */
  compile(data: Record<string, unknown>): SurfaceComponent[];
  actions?: { actionKey: string; label: string; ttlMs: number }[];
}
declare module '@keeco/cordis' {
  interface Context {
    genui: GenuiService;
  }
}

/** GenUI owns protocol discovery, publication, persistence and action dispatch.
 * Session supplies membership/provenance facts; effect owners retain authority. */
export class GenuiService extends Service {
  readonly interactions = new GenuiInteractions();
  private readonly protocols = new Map<string, GenuiProtocol>();
  private surfaces?: GenuiSurfaces;
  constructor(ctx: Context) {
    super(ctx, 'genui');
  }

  bindSession(options: ConstructorParameters<typeof GenuiSurfaces>[0]): this {
    if (this.surfaces) throw new Error('genui_session_already_bound');
    this.surfaces = new GenuiSurfaces(options);
    return this;
  }
  private owner(): GenuiSurfaces {
    if (!this.surfaces) throw new Error('genui_session_unavailable');
    return this.surfaces;
  }
  publish(...args: Parameters<GenuiSurfaces['publish']>) {
    return this.owner().publish(...args);
  }
  get(...args: Parameters<GenuiSurfaces['get']>) {
    return this.owner().get(...args);
  }
  act(...args: Parameters<GenuiSurfaces['act']>) {
    return this.owner().act(...args);
  }
  recoverPending(...args: Parameters<GenuiSurfaces['recoverPending']>) {
    return this.owner().recoverPending(...args);
  }

  register(protocol: GenuiProtocol): () => void {
    const { descriptor } = protocol;
    genuiRequestSchema.parse({
      protocol: descriptor.protocol,
      version: descriptor.version,
      data: {}
    });
    const key = `${descriptor.protocol}@${descriptor.version}`;
    if (this.protocols.has(key)) throw new Error(`genui_protocol_already_registered: ${key}`);
    const registered = {
      ...protocol,
      descriptor: structuredClone(descriptor),
      ...(protocol.actions ? { actions: structuredClone(protocol.actions) } : {})
    };
    this.protocols.set(key, registered);
    // Uses the calling plugin's Cordis scope; unload removes discovery/generation.
    return this.ctx.effect(() => () => {
      if (this.protocols.get(key) === registered) this.protocols.delete(key);
    });
  }

  list(): GenuiDescriptor[] {
    return [...this.protocols.values()].map(({ descriptor }) => structuredClone(descriptor));
  }

  prepare(request: GenuiRequest): {
    rendererKey: string;
    components: SurfaceComponent[];
    actions?: NonNullable<GenuiProtocol['actions']>;
  } {
    const input = genuiRequestSchema.parse(request);
    const protocol = this.protocols.get(`${input.protocol}@${input.version}`);
    if (!protocol) throw new Error('genui_protocol_unavailable');
    const components = z
      .array(surfaceComponentSchema)
      .min(1)
      .max(256)
      .parse(protocol.compile(input.data));
    return {
      rendererKey: `genui:${input.protocol}@${input.version}`,
      components,
      ...(protocol.actions ? { actions: structuredClone(protocol.actions) } : {})
    };
  }
}

const baiduInput = z.strictObject({ query: z.string().trim().max(500).default('') });
export const baiduSearchProtocol: GenuiProtocol = {
  descriptor: {
    protocol: 'baidu.search',
    version: '1.0.0',
    title: '百度一下',
    source: 'KeeCo',
    description: '在消息中放入可编辑的搜索框，点击“百度一下”打开百度搜索结果。',
    tags: ['搜索', '交互卡片'],
    inputSchema: z.toJSONSchema(baiduInput),
    guidance:
      'Use baidu.search@1.0.0 to offer an editable Baidu search card. data.query is the initial query (0–500 characters). Publication does not perform a search. Only the user submitting the form navigates to Baidu. Never claim search results were retrieved.',
    interaction: 'external-navigation',
    example: { protocol: 'baidu.search', version: '1.0.0', data: { query: '生成式 UI' } }
  },
  compile(data) {
    const { query } = baiduInput.parse(data);
    return [{ component: 'web_search', engine: 'baidu', query }];
  }
};

const a2uiInput = z.strictObject({ jsonl: z.string().min(1).max(200_000) });
export const a2uiProtocol: GenuiProtocol = {
  descriptor: {
    protocol: 'a2ui',
    version: '0.9.0',
    title: 'A2UI',
    source: 'KeeCo / A2UI',
    description: '使用已有 A2UI v0.9 组件目录生成表单、图表和数据界面。',
    tags: ['表单', '图表'],
    inputSchema: z.toJSONSchema(a2uiInput),
    guidance:
      'Supply original A2UI v0.9 JSONL in data.jsonl. Session validates the installed catalog and topology before publication. This entry admits local data controls only; server actions must use session.surface.publish with explicitly admitted action contracts.',
    interaction: 'session-action',
    example: {
      protocol: 'a2ui',
      version: '0.9.0',
      data: {
        jsonl: [
          {
            version: 'v0.9',
            createSurface: {
              surfaceId: 'example',
              catalogId: 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json'
            }
          },
          {
            version: 'v0.9',
            updateComponents: {
              surfaceId: 'example',
              components: [{ id: 'root', component: 'Text', text: '你好，GenUI' }]
            }
          }
        ]
          .map((line) => JSON.stringify(line))
          .join('\n')
      }
    }
  },
  compile(data) {
    return [{ component: 'a2ui', jsonl: a2uiInput.parse(data).jsonl }];
  }
};

const promptInput = z.strictObject({
  question: z.string().trim().min(3).max(160),
  choices: z.array(z.string().trim().min(1).max(40)).min(2).max(5)
});
export const userPromptProtocol: GenuiProtocol = {
  descriptor: {
    protocol: 'user.prompt',
    version: '1.0.0',
    title: '了解你的需要',
    source: 'KeeCo',
    description: '用一个问题收集与当前协作有关的信息，支持选择、自由回答与跳过。',
    tags: ['信息收集', '提问'],
    inputSchema: z.toJSONSchema(promptInput),
    guidance:
      'Ask one useful contextual question with 2–5 choices. Free text and skip are automatic. Do not collect unnecessary sensitive information or repeatedly ask known questions. Publishing never saves memory or grants permissions. Only a submitted answer enters the conversation.',
    interaction: 'session-action',
    example: {
      protocol: 'user.prompt',
      version: '1.0.0',
      data: { question: '这次希望我怎样帮助你？', choices: ['先梳理思路', '直接开始执行'] }
    }
  },
  compile(data) {
    const { question, choices } = promptInput.parse(data);
    return [{ component: 'a2ui', jsonl: userPromptJsonl(question, choices) }];
  },
  actions: [{ actionKey: 'session.input', label: '回应', ttlMs: 900_000 }]
};

export const permissionProtocol: GenuiProtocol = {
  descriptor: {
    protocol: 'permission.request',
    version: '1.0.0',
    title: '授权确认',
    source: 'KeeCo',
    generation: 'host-only',
    tags: ['授权', '确认'],
    interaction: 'session-action',
    description: '展示真实待授权操作的范围与原因，允许用户批准或拒绝，防止重复或过期确认。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        callId: { type: 'string' },
        requestDigest: { type: 'string' }
      },
      required: ['runId', 'callId', 'requestDigest'],
      additionalProperties: false
    },
    guidance:
      'Host-only protocol. Only a real pending execution approval can produce this card. Models must not publish permission requests or synthesize approval digests. Human decisions go through ctx.genui.interactions.decidePermission; the execution owner checks the original request, current authority, digest, expiry and pending state.',
    example: {
      protocol: 'permission.request',
      version: '1.0.0',
      data: {
        runId: '<host-provided>',
        callId: '<host-provided>',
        requestDigest: '<host-provided>'
      }
    }
  },
  compile() {
    throw new Error('genui_permission_requires_pending_execution_request');
  }
};

export function createGenuiPlugin(): Plugin.Object {
  return {
    name: 'keeco-genui',
    apply(ctx) {
      const service = new GenuiService(ctx);
      service.register(baiduSearchProtocol);
      service.register(a2uiProtocol);
      service.register(userPromptProtocol);
      service.register(permissionProtocol);
    }
  };
}

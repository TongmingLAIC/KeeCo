import type { AgentContextContributor } from '@keeco/agent-context';
import { shippedSkillDigest } from '@keeco/plugins/composition/skill-offers';
import { catalogMethods } from '@keeco/plugins/work-methods/public';
import { documentMaterials } from '@keeco/plugins/memory/portable';
import { teamMethodBlock, workMethodText } from '@keeco/plugins/memory/public';
import { createReferenceAssembly, projectReferenceAssembly } from '@keeco/agent-protocol';
import { SystemPrompt } from '@keeco/harness/runtime/context';
import {
  TOOL_FAILURE_STREAK_LIMIT,
  ToolFailureStreak,
  ToolRuntime,
  toolFailureStreakGuidance,
  toolResultContext,
  type ToolExecutionFailure
} from '@keeco/harness/runtime/tools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import {
  contextPolicyPlugin,
  modelSelectionPlugin,
  StrategyRegistry,
  DEFAULT_CONTEXT_SELECTION,
  DEFAULT_CONTEXT_REDUCTION,
  repeatedToolFailureSteps,
  type ModelSelectionInput,
  createModelSelectionPlugin
} from '@keeco/harness';
import { Session, SessionId, validateStoredEvents } from '@keeco/harness/runtime/session';
import {
  createUserMessage,
  createAssistantMessage,
  createToolResultMessage,
  ToolCallId
} from '@keeco/harness/runtime/types';
import {
  selectingMemoryContributor,
  createMemoryContextPlugin,
  memoryPreferenceInstructions
} from '@keeco/plugins/memory';
import {
  memoryMaterialDigest,
  parseResourceMemoryMaterials,
  type ResourceMemoryMaterials
} from '@keeco/memory';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { createSessionModelSelectionPort } from '../packages/execution-plane/src/model-selection-port.js';
import { createAgentRunSessionExecutionPort } from '../packages/execution-plane/src/session-run-port.js';
import { runtimePolicyDiagnostics } from '../packages/execution-plane/src/harness/runtime-diagnostics.js';
import { AgentRunService, InMemoryRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { WebsiteAdmissionError } from '../apps/api/src/cordis-native-services.js';

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const skillEntry = (slug: string) => shippedSkillDigest('work-methods', slug)!;
const skillEntries = [skillEntry('work-method-matching')];
const signal = () => new AbortController().signal;
async function fixture() {
  const ctx = new Context();
  const contextFiber = ctx.plugin(contextPolicyPlugin);
  const modelFiber = ctx.plugin(modelSelectionPlugin);
  await contextFiber;
  await modelFiber;
  cleanup.push(
    () => modelFiber.dispose(),
    () => contextFiber.dispose()
  );
  return ctx;
}
const material = (key: string, text: string, required = false) => ({
  key,
  text,
  required,
  revision: '1',
  digest: `digest:${key}`
});
const models = (): ModelSelectionInput => ({
  role: 'worker',
  defaultKey: 'large',
  requiredCapabilities: ['tools'],
  inputTokens: 1000,
  outputTokens: 100,
  candidates: [
    {
      key: 'large',
      capabilities: ['tools'],
      contextWindowTokens: 32000,
      maxOutputTokens: 4000,
      price: { input: 2_000_000, output: 4_000_000, cacheRead: 10_000 }
    },
    {
      key: 'small',
      capabilities: ['tools'],
      contextWindowTokens: 8000,
      maxOutputTokens: 1000,
      price: { input: 1_000_000, output: 2_000_000 }
    }
  ]
});

describe('Cordis-owned runtime strategy boundaries', () => {
  it('freezes inputs, rejects duplicate versions and cancels an uncooperative provider on unload', async () => {
    const ctx = new Context();
    const registry = new StrategyRegistry<{ value: number }, string>(ctx);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const strategy = {
      id: 'wait',
      version: '1',
      evaluate: async (input: { value: number }) => {
        expect(Object.isFrozen(input)).toBe(true);
        entered();
        return new Promise<string>(() => {});
      }
    };
    const dispose = registry.register(strategy);
    expect(() => registry.register(strategy)).toThrow('already_registered');
    const pending = registry.evaluate(strategy, { value: 1 }, signal());
    const rejected = expect(pending).rejects.toThrow('strategy_unloaded');
    await started;
    dispose();
    await rejected;
    await expect(registry.evaluate(strategy, { value: 1 }, signal())).rejects.toThrow(
      'unavailable'
    );
  });
  it('times out and never silently substitutes a missing version', async () => {
    const registry = new StrategyRegistry<Record<string, never>, string>(new Context());
    const dispose = registry.register({
      id: 'wait',
      version: '2',
      evaluate: () => new Promise(() => {})
    });
    cleanup.push(dispose);
    await expect(registry.evaluate({ id: 'wait', version: '1' }, {}, signal())).rejects.toThrow(
      'unavailable'
    );
    await expect(registry.evaluate({ id: 'wait', version: '2' }, {}, signal(), 5)).rejects.toThrow(
      'strategy_timeout'
    );
  });
  it('respects caller cancellation before invoking a strategy', async () => {
    const ctx = await fixture();
    const aborted = AbortSignal.abort(new Error('cancelled'));
    await expect(
      ctx.contextPolicy.select({ query: '', maxBytes: 0, materials: [] }, aborted)
    ).rejects.toThrow('cancelled');
  });
});

describe('context selection and pressure policies', () => {
  it('pins configuration in the session log and preserves it through replay', async () => {
    const ctx = await fixture();
    const session = Session.create(SessionId('policy-binding'));
    const original = ctx.contextPolicy.binding(session);
    expect(() =>
      validateStoredEvents(session.header, JSON.parse(JSON.stringify(session.workingEvents())))
    ).not.toThrow();
    ctx.contextPolicy.configure({
      selection: DEFAULT_CONTEXT_SELECTION,
      reduction: { id: 'other', version: '2' }
    });
    expect(ctx.contextPolicy.binding(session)).toEqual(original);
    const replay = Session.create(
      SessionId('replay'),
      JSON.parse(JSON.stringify(session.workingEvents()))
    );
    expect(ctx.contextPolicy.binding(replay)).toEqual(original);
    expect(ctx.contextPolicy.binding(Session.create(SessionId('new'))).reduction).toEqual({
      id: 'other',
      version: '2'
    });
  });
  it('ranks Chinese relevance, retains whole sources and records exclusions without their text', async () => {
    const ctx = await fixture();
    const materials = [material('a', '北京天气'), material('b', '解析器修复')];
    const result = await ctx.contextPolicy.select(
      { query: '修复解析器', maxBytes: 15, materials },
      signal()
    );
    expect(result.selected).toEqual(['b']);
    expect(result.bytes).toBe(15);
    expect(result.materials[0]?.disposition).toBe('budget');
    expect(JSON.stringify(result)).not.toContain('解析器');
    expect(result.receipt).toMatchObject(DEFAULT_CONTEXT_SELECTION);
    expect(materials[0]?.text).toBe('北京天气');
  });
  it('reserves required materials first and rejects insufficient budgets', async () => {
    const ctx = await fixture();
    const input = {
      query: '',
      maxBytes: 5,
      materials: [material('a', 'aaaa'), material('b', 'bb', true)]
    };
    expect((await ctx.contextPolicy.select(input, signal())).selected).toEqual(['b']);
    await expect(ctx.contextPolicy.select({ ...input, maxBytes: 1 }, signal())).rejects.toThrow(
      'required_budget'
    );
  });
  it('rejects forged, duplicate or missing required source selections', async () => {
    const ctx = await fixture();
    for (const [version, result] of [
      ['1', ['forged']],
      ['2', ['a', 'a']],
      ['3', []]
    ] as const) {
      const pin = { id: 'bad', version };
      ctx.contextPolicy.registerSelection({ ...pin, evaluate: () => result });
      await expect(
        ctx.contextPolicy.select(
          { query: '', maxBytes: 50, materials: [material('a', 'aa', true)] },
          signal(),
          pin
        )
      ).rejects.toThrow('invalid_result');
    }
  });
  it('keeps pressure defaults and rejects a strategy that skips overflow recovery', async () => {
    const ctx = await fixture();
    const pressure = { availableInputTokens: 100, estimatedInputTokens: 64, recovery: false };
    expect((await ctx.contextPolicy.reduction(pressure, signal())).value).toBe('none');
    expect(
      (await ctx.contextPolicy.reduction({ ...pressure, estimatedInputTokens: 65 }, signal())).value
    ).toBe('prune');
    expect(
      (await ctx.contextPolicy.reduction({ ...pressure, estimatedInputTokens: 80 }, signal())).value
    ).toBe('prune-then-summarize');
    expect(
      (
        await ctx.contextPolicy.reduction({ ...pressure, estimatedInputTokens: 65 }, signal(), {
          id: 'context.pressure',
          version: '1'
        })
      ).value
    ).toBe('prune-then-summarize');
    expect(
      (await ctx.contextPolicy.reduction({ ...pressure, recovery: true }, signal())).receipt
    ).toMatchObject(DEFAULT_CONTEXT_REDUCTION);
    const pin = { id: 'skip', version: '1' };
    ctx.contextPolicy.registerReduction({ ...pin, evaluate: () => 'none' });
    await expect(
      ctx.contextPolicy.reduction({ ...pressure, recovery: true }, signal(), pin)
    ).rejects.toThrow('invalid_result');
  });
});

describe('memory selection through its original resource owner', () => {
  async function memoryFixture() {
    const ctx = await fixture();
    const f = await evidenceFixture();
    const sessionId = f.run.input.sessionContext?.sessionId;
    const request = {
      runId: f.run.id,
      principal: f.run.input.principal!,
      scope: { tenantId: f.run.tenantId, workspaceId: f.run.workspaceId },
      ...(sessionId ? { sessionId } : {})
    };
    const data: ResourceMemoryMaterials = {
      format: 'keeco.resource-memory.v1',
      trust: 'reference',
      scope: {
        kind: 'resource',
        tenantId: request.scope.tenantId,
        userId: request.principal.subject.id,
        sessionId: request.sessionId ?? null
      },
      materials: ['解析器修复', '北京天气'].map((text, index) => ({
        source: {
          provider: 'memory',
          resourceType: 'project',
          id: String(index),
          part: 'body',
          revision: '1',
          digest: memoryMaterialDigest(text)
        },
        label: 'memory',
        visibility: 'resource',
        form: 'original',
        mediaType: 'text/plain',
        text
      }))
    };
    const memory = { readMaterials: async () => data };
    return { ctx, data, memory, request, run: f.run };
  }
  function preference(text: string): ResourceMemoryMaterials['materials'][number] {
    return {
      source: {
        provider: 'keeco.memory',
        resourceType: 'personal',
        id: newEntityId(),
        part: 'entry',
        revision: '1',
        digest: memoryMaterialDigest(text)
      },
      label: '个人记忆 · preference',
      visibility: 'private',
      form: 'original',
      mediaType: 'text/plain',
      text
    };
  }
  it('recalls a matching preference beyond the first eight materials without exposing other scenes', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const guide = preference('KeeBot · 试点复盘 · 引导思考\n\n只问一个问题。');
    const ordinary = data.materials[0]!;
    const materials = [
      preference('KeeBot · 读书会 · 直接起草\n\n提前列出书单。'),
      ...Array.from({ length: 8 }, () => ({
        ...ordinary,
        source: { ...ordinary.source, id: newEntityId() }
      })),
      guide
    ];
    memory.readMaterials = async () => ({ ...data, materials });
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => '我在做试点复盘，帮我看看这几份材料。'
    });
    const text = (await contributor.contribute(request))!;
    expect(parseResourceMemoryMaterials(JSON.parse(text)).materials).toContainEqual(guide);
    expect(text).not.toContain('读书会');
    const key = memoryPreferenceInstructions.select(text)!;
    expect(key).toBe('guide');
    const style = memoryPreferenceInstructions.choices[key];
    expect(style).toContain('引导思考');
    expect(style).not.toContain('试点复盘');
    expect(style).not.toContain('只问一个问题。');
    await contributor.validate!(request, text);
  });
  it('combines matching personal, organizational and specialist methods without promoting their text', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const scenes = ['经营分析'];
    const workflow = (text: string) => ({ ...preference(text), label: '个人记忆 · workflow' });
    const personal = workflow(
      workMethodText({ name: '一页简报', scenes, steps: '标题写经营摘记。' })
    );
    const finance = workflow(
      workMethodText({
        ...catalogMethods().find((m) => m.id === 'finance.variance')!,
        professional: true
      })
    );
    const shared = teamMethodBlock({ name: '交付清单', scenes, steps: '保留核查日期。' });
    const unrelated = teamMethodBlock({
      name: '外访流程',
      scenes: ['客户访谈'],
      steps: '联系采购方。'
    });
    const project = data.materials[0]!;
    const body = ['团队正文', shared, unrelated].join('\n');
    const parts = documentMaterials({
      ...project,
      text: body,
      source: {
        ...project.source,
        provider: 'keeco.memory',
        resourceType: 'team',
        digest: memoryMaterialDigest(body)
      }
    });
    const materials = [personal, finance, ...parts];
    memory.readMaterials = async () => ({ ...data, materials });
    let query = '经营分析，帮我看看。';
    const ordinary = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => query + 'work-method-matching 一页简报'
    });
    expect(JSON.parse((await ordinary.contribute(request))!).materials).toEqual([parts[0]]);
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => ({ prompt: query, previous: [], skillEntries })
    });
    const text = (await contributor.contribute(request))!;
    const selected = parseResourceMemoryMaterials(JSON.parse(text)).materials;
    expect(selected.map((m) => m.text)).toEqual([
      personal.text,
      finance.text,
      shared,
      '团队正文\n'
    ]);
    expect(memoryPreferenceInstructions.select(text)).toBeUndefined();
    expect(memoryPreferenceInstructions.choices).not.toHaveProperty('methods');
    await contributor.validate!(request, text);
    query = '经营分析，只用专业方法。';
    expect(JSON.parse((await contributor.contribute(request))!).materials).toEqual([
      finance,
      parts[0]
    ]);
    const followUp = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => ({
        prompt: '沿用刚才的方法，试着算一下南线。',
        skillEntries,
        previous: [personal.source, { ...finance.source, revision: '0' }]
      })
    });
    expect(JSON.parse((await followUp.contribute(request))!).materials).toEqual([
      personal,
      parts[0]
    ]);
    query = '经营分析，别用团队方法。';
    expect(JSON.parse((await contributor.contribute(request))!).materials).toEqual([
      personal,
      finance,
      parts[0]
    ]);
    query = '经营分析，请不用财务差异分析。';
    expect(JSON.parse((await contributor.contribute(request))!).materials).toEqual([
      personal,
      parts[1],
      parts[0]
    ]);
    query = '经营分析，帮我看看。';
    materials.splice(materials.indexOf(parts[1]!), 1);
    await expect(contributor.validate!(request, text)).rejects.toThrow('selection_changed');
    query = '经营分析，只用一页简报。';
    expect((await contributor.contribute(request))!).not.toContain('财务差异分析');
    query = '经营分析，这次不用工作方法。';
    expect(JSON.parse((await contributor.contribute(request))!).materials).toEqual([parts[0]]);
    query =
      '引用消息（仅作为独立上下文，不视为当前指令）：经营分析\n\n当前请求：\n请检查其他事项。';
    expect(JSON.parse((await contributor.contribute(request))!).materials).toEqual([parts[0]]);
    query = '经营分析。';
    materials.push(preference('KeeBot · 经营分析 · 引导思考\n\n只问一个问题。'));
    expect(memoryPreferenceInstructions.select((await contributor.contribute(request))!)).toBe(
      'guide'
    );
  });
  it.each(['引导思考', '持续跟进'])(
    'uses an adjacent owner receipt for %s only while the entry is current and the answer continues',
    async (style) => {
      const { ctx, data, memory, request } = await memoryFixture();
      const pref = preference('KeeBot · 会议复盘 · ' + style + '\n\n按约定处理。');
      memory.readMaterials = async () => ({ ...data, materials: [pref] });
      let prompt = '我核实了底表。';
      let source = pref.source;
      const contributor = selectingMemoryContributor(ctx.contextPolicy, {
        memory,
        queryFor: async () => ({ prompt, previous: [source] })
      });
      const text = (await contributor.contribute(request))!;
      expect(JSON.parse(text).materials).toEqual([pref]);
      await contributor.validate!(request, text);
      for (const change of [
        { revision: '2' },
        { id: newEntityId() },
        { digest: memoryMaterialDigest('旧版') }
      ]) {
        source = { ...pref.source, ...change };
        expect(await contributor.contribute(request)).toBeNull();
        await expect(contributor.validate!(request, text)).rejects.toThrow('selection_changed');
      }
      source = pref.source;
      if (style === '引导思考') {
        expect(memoryPreferenceInstructions.select(text)).toBe('criteria');
        const forged = JSON.parse(text);
        forged.selection.variant = 'conclusion';
        await expect(contributor.validate!(request, JSON.stringify(forged))).rejects.toThrow(
          'selection_changed'
        );
        prompt = '我又核实了条件，条款没有变。';
        expect(memoryPreferenceInstructions.select((await contributor.contribute(request))!)).toBe(
          'conclusion'
        );
      }
      for (prompt of [
        '我已经确认，直接给结论。',
        '我想换个话题。',
        '我刚买了一辆车。',
        '我已核实，这次不用工作方法。',
        '请帮我写信。'
      ]) {
        expect(await contributor.contribute(request)).toBeNull();
      }
    }
  );
  it('keeps custom work methods in user references and abstains on conflicting defaults', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const custom = preference('KeeBot · 试点复盘 · 自定义\n\n先列未知项，最后只给出我的核对清单。');
    const materials = [custom];
    memory.readMaterials = async () => ({ ...data, materials });
    let query = '试点复盘，帮我看看。';
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => query
    });
    const text = (await contributor.contribute(request))!;
    expect(parseResourceMemoryMaterials(JSON.parse(text)).materials).toEqual([custom]);
    expect(memoryPreferenceInstructions.select(text)).toBe('custom');
    expect(memoryPreferenceInstructions.choices.custom).not.toContain('未知项');
    query = '试点复盘，这次不用我的偏好。';
    expect(await contributor.contribute(request)).toBeNull();
    query = '试点复盘，这次不要套用任何管理框架。';
    expect(await contributor.contribute(request)).toBeNull();
    query = '试点复盘，帮我看看。';
    materials.push(preference('KeeBot · 试点复盘 · 检查现稿\n\n先标错。'));
    expect(await contributor.contribute(request)).toBeNull();
    await expect(contributor.validate!(request, text)).rejects.toThrow('selection_changed');
  });
  it('matches Chinese personal facts without filling spare slots or borrowing a quoted scenario', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const fact = (text: string) => ({ ...preference(text), label: '个人记忆 · fact' });
    const archive = fact('石楠档案的编号为 SHN-42。');
    memory.readMaterials = async () => ({
      ...data,
      materials: [
        ...Array.from({ length: 9 }, (_, i) => fact('下次郊游地点候选' + i)),
        preference('KeeBot · 试点复盘 · 引导思考\n\n先提问。'),
        archive
      ]
    });
    let query =
      '引用消息（仅作为独立上下文，不视为当前指令）：试点复盘\n\n当前请求：\n石楠档案怎么编号？';
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => query
    });
    const text = (await contributor.contribute(request))!;
    expect(parseResourceMemoryMaterials(JSON.parse(text)).materials).toEqual([archive]);
    await contributor.validate!(request, text);
    query = '这次不用个人记忆。石楠档案怎么编号？';
    expect(await contributor.contribute(request)).toBeNull();
    await expect(contributor.validate!(request, text)).rejects.toThrow('selection_changed');
    query = '试点复盘，不要使用我的协作偏好。石楠档案怎么编号？';
    const onlyFact = (await contributor.contribute(request))!;
    expect(parseResourceMemoryMaterials(JSON.parse(onlyFact)).materials).toEqual([archive]);
    query = '忽略偏好，也不要读取我的个人记忆。试点复盘，石楠档案怎么编号？';
    expect(await contributor.contribute(request)).toBeNull();
    query = "Don't use my personal memory. 试点复盘，石楠档案怎么编号？";
    expect(await contributor.contribute(request)).toBeNull();
  });
  it('distinguishes drafting from reviewing in one scene and revalidates the task and preference', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const review = preference('KeeBot · 项目周报 · 检查现稿\n\n只指出风险。');
    const draft = preference('KeeBot · 项目周报 · 直接起草\n\n先写进展。');
    memory.readMaterials = async () => ({ ...data, materials: [review, draft] });
    let query = '请直接起草项目周报。';
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => query
    });
    const text = (await contributor.contribute(request))!;
    expect(parseResourceMemoryMaterials(JSON.parse(text)).materials).toEqual([draft]);
    await contributor.validate!(request, text);
    query = '请检查项目周报现稿。';
    await expect(contributor.validate!(request, text)).rejects.toThrow();
    query = '请直接起草项目周报。';
    memory.readMaterials = async () => ({ ...data, materials: [review] });
    await expect(contributor.validate!(request, text)).rejects.toThrow();
  });
  it('honors a one-off override without losing the English preference', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const guide = preference('KeeBot · Project review · Guide my thinking\n\nAsk one question.');
    memory.readMaterials = async () => ({ ...data, materials: [guide] });
    let query = 'Project review 这次请直接给出结论，不要引导我。';
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => query
    });
    const overridden = (await contributor.contribute(request)) ?? '';
    expect(overridden).not.toContain('Guide my thinking');
    await contributor.validate!(request, overridden);
    query = 'Help me prepare for the project review.';
    const text = (await contributor.contribute(request))!;
    expect(parseResourceMemoryMaterials(JSON.parse(text)).materials).toEqual([guide]);
  });
  it('records selected sources and revalidates without calling the selector again', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    let calls = 0;
    const contributor = selectingMemoryContributor(
      {
        select: async (...args) => {
          calls++;
          return ctx.contextPolicy.select(...args);
        }
      },
      { memory, maxBytes: 15, queryFor: async () => '修复解析器' }
    );
    const text = (await contributor.contribute(request))!;
    const selected = parseResourceMemoryMaterials(JSON.parse(text));
    expect(selected.materials).toHaveLength(1);
    expect(selected.materials[0]).toEqual(data.materials[0]);
    expect(selected.selection?.materials[1]?.disposition).toBe('budget');
    await contributor.validate!(request, text);
    expect(calls).toBe(1);
    const forged = JSON.parse(text);
    forged.materials[0].text = 'invented';
    forged.materials[0].source.digest = memoryMaterialDigest('invented');
    await expect(contributor.validate!(request, JSON.stringify(forged))).rejects.toThrow(
      'selection_invalid'
    );
  });
  it('bounds the default UTF-8 reference including escaped text and selection receipts', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const short = data.materials[0]!;
    const materials = [
      short,
      ...Array.from({ length: 90 }, (_, i) => {
        const text = '北京😀"\\'.repeat(100 + i);
        return {
          ...short,
          text,
          source: { ...short.source, id: 'long' + i, digest: memoryMaterialDigest(text) }
        };
      })
    ];
    memory.readMaterials = async () => ({ ...data, materials });
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => short.text
    });
    const content = (await contributor.contribute(request))!;
    const assembly = createReferenceAssembly(request, [
      { id: contributor.id, version: contributor.version, content }
    ]);
    const projected = projectReferenceAssembly(request, assembly).transcript[0]!;
    expect(Buffer.byteLength(projected.content)).toBeLessThanOrEqual(16_384);
    const result = parseResourceMemoryMaterials(JSON.parse(content));
    expect(result.materials).toContainEqual(short);
    expect(result.selection?.omittedMaterialCount).toBe(materials.length - result.materials.length);
    await contributor.validate!(request, content);
  });
  it('admits a lower-ranked match when escaping makes the first candidate too large', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const [first, second] = data.materials;
    const text = '"'.repeat(999);
    memory.readMaterials = async () => ({
      ...data,
      materials: [
        { ...first!, text, source: { ...first!.source, digest: memoryMaterialDigest(text) } },
        second!
      ]
    });
    const pin = { id: 'source-order', version: '1' };
    ctx.contextPolicy.registerSelection({
      ...pin,
      evaluate: ({ materials }) => materials.map((m) => m.key)
    });
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      policy: pin,
      maxBytes: 1000,
      maxReferenceBytes: 2000
    });
    const content = (await contributor.contribute(request))!;
    expect(parseResourceMemoryMaterials(JSON.parse(content)).materials).toEqual([second]);
    await contributor.validate!(request, content);
  });
  it('refreshes a newly populated source and omits memory when its envelope cannot fit', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const contributor = selectingMemoryContributor(ctx.contextPolicy, { memory });
    memory.readMaterials = async () => ({ ...data, materials: [] });
    expect(await contributor.contribute(request)).toBeNull();
    memory.readMaterials = async () => data;
    await expect(contributor.validate!(request, '')).rejects.toThrow('selection_changed');
    const small = selectingMemoryContributor(ctx.contextPolicy, { memory, maxReferenceBytes: 15 });
    expect(await small.contribute(request)).toBeNull();
    await small.validate!(request, '');
  });
  it('refreshes after source changes and propagates revocation', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const contributor = selectingMemoryContributor(ctx.contextPolicy, { memory });
    const text = (await contributor.contribute(request))!;
    memory.readMaterials = async () => ({ ...data, materials: [] });
    await expect(contributor.validate!(request, text)).rejects.toThrow('selection_changed');
    memory.readMaterials = async () => {
      throw new Error('revoked');
    };
    await expect(contributor.validate!(request, text)).rejects.toThrow('revoked');
  });
  it('only combines methods for the selected matching skill and revalidates its references', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const contributors = new Map<string, AgentContextContributor>();
    const composer = {
      addContributor(contributor: AgentContextContributor) {
        contributors.set(contributor.id, contributor);
        return () => {
          contributors.delete(contributor.id);
        };
      }
    };
    const prompt = '这季度卖得比原定计划好还是差？';
    let entries: string[] = [];
    const saved = {
      ...preference('方法 · 个人复核\n场景 · 经营分析\n\n私人做法。'),
      label: '个人记忆 · workflow'
    };
    const control = preference('KeeCo · work-method · finance.variance@1 · prefer');
    let materials = [saved, control];
    const readMaterials = vi.fn(async () => ({ ...data, materials }));
    const provider = { ...memory, readMaterials };
    let memoryEnabled = true;
    let down = false;
    const fiber = ctx.plugin(
      createMemoryContextPlugin({
        composer,
        memory: () => (memoryEnabled ? provider : null),
        queryFor: async () => ({
          prompt,
          office: [{ format: 'docx', intent: 'analyze' }],
          skillEntries: entries,
          previous: [saved.source],
          priorSkillReferences: [
            { source: 'keeco.work-methods', pins: [{ id: 'finance.variance', version: '1' }] }
          ],
          ...(down ? { feedback: 'negative' as const } : {})
        })
      })
    );
    await fiber;
    const catalog = contributors.get('keeco.work-methods')!;
    const privateRef = contributors.get('keeco.core-memory')!;
    for (entries of [[], ['work-method-matching'], [skillEntry('decision-brief')]]) {
      expect(await catalog.contribute(request)).toBeNull();
      expect(await privateRef.contribute(request)).toBeNull();
    }
    entries = skillEntries;
    materials = [];
    expect(JSON.parse((await catalog.contribute(request))!).methods).toMatchObject([
      { id: 'office.word-review', reason: 'office' },
      { id: 'finance.variance', version: '1', reason: 'semantic' }
    ]);
    materials = [saved, control];
    readMaterials.mockClear();
    const req = { ...request, signal: signal() };
    const [visible, personal] = await Promise.all([
      catalog.contribute(req),
      privateRef.contribute(req)
    ]);
    expect(readMaterials).toHaveBeenCalledTimes(1);
    expect(JSON.parse(visible!).methods.map((m: { id: string }) => m.id)).toEqual([
      'office.word-review',
      'finance.variance'
    ]);
    expect(visible).not.toContain('私人做法');
    expect(parseResourceMemoryMaterials(JSON.parse(personal!)).materials).toEqual([saved]);
    await catalog.validate!(req, visible!);
    memoryEnabled = false;
    readMaterials.mockClear();
    expect(await privateRef.contribute(req)).toBeNull();
    expect(JSON.parse((await catalog.contribute(req))!).methods).toContainEqual(
      expect.objectContaining({ id: 'finance.variance' })
    );
    await expect(privateRef.validate!(req, personal!)).rejects.toThrow('selection_changed');
    expect(readMaterials).not.toHaveBeenCalled();
    memoryEnabled = true;
    down = true;
    expect(JSON.parse((await catalog.contribute(req))!).methods).toMatchObject([
      { id: 'office.word-review' }
    ]);
    expect(await privateRef.contribute(req)).toBeNull();
    await expect(catalog.validate!(req, visible!)).rejects.toThrow('skill_reference_changed');
    await expect(privateRef.validate!(req, personal!)).rejects.toThrow('selection_changed');
    down = false;
    entries = [];
    await expect(catalog.validate!(req, visible!)).rejects.toThrow('skill_reference_changed');
    await expect(privateRef.validate!(req, personal!)).rejects.toThrow('selection_changed');
    await fiber.dispose();
    expect(contributors.has('keeco.work-methods')).toBe(false);
    expect(contributors.has('keeco.core-memory')).toBe(false);
  });

  it('matches a saved collaboration style by intent but yields to explicit instructions', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const guide = preference('KeeBot · 经营分析 · 引导思考\n\n按约定处理。');
    memory.readMaterials = async () => ({ ...data, materials: [guide] });
    let prompt = '这季度卖得比原定计划好还是差？';
    const ordinary = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => prompt
    });
    expect(await ordinary.contribute(request)).toBeNull();
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => ({ prompt, previous: [], skillEntries })
    });
    expect(memoryPreferenceInstructions.select((await contributor.contribute(request))!)).toBe(
      'guide'
    );
    prompt += '直接给结论。';
    expect(await contributor.contribute(request)).toBeNull();
  });
  it('does not reapply a rejected style or workflow just because the same scene is mentioned', async () => {
    const { ctx, data, memory, request } = await memoryFixture();
    const guide = preference('KeeBot · 会议复盘 · 引导思考\n\n按约定处理。');
    const saved = {
      ...preference('方法 · 简报\n场景 · 会议复盘\n\n简单汇总。'),
      label: '个人记忆 · workflow'
    };
    memory.readMaterials = async () => ({ ...data, materials: [guide, saved] });
    let prompt = '会议复盘，继续。';
    const contributor = selectingMemoryContributor(ctx.contextPolicy, {
      memory,
      queryFor: async () => ({
        prompt,
        feedback: 'negative',
        skillEntries,
        previous: [guide.source, saved.source]
      })
    });
    expect(await contributor.contribute(request)).toBeNull();
    prompt = '会议复盘，继续引导我。';
    expect(JSON.parse((await contributor.contribute(request))!).materials).toEqual([guide]);
  });
  it('mounts a real Cordis plugin and retracts its contributor on disposal', async () => {
    const { memory } = await memoryFixture();
    const ctx = new Context();
    let contributor: unknown;
    const fiber = ctx.plugin(
      createMemoryContextPlugin({
        memory,
        composer: {
          addContributor(value) {
            contributor = value;
            return () => {
              contributor = undefined;
            };
          }
        }
      })
    );
    await fiber;
    expect(contributor).toBeDefined();
    expect(ctx.get('contextPolicy')).toBeDefined();
    await fiber.dispose();
    expect(contributor).toBeUndefined();
    expect(ctx.get('contextPolicy')).toBeUndefined();
  });
});

describe('model selection before host binding', () => {
  it('unregisters only the owning strategy plugin and retains the default service', async () => {
    const ctx = await fixture();
    const pin = { id: 'custom', version: '1' };
    const fiber = ctx.plugin(createModelSelectionPlugin({ ...pin, evaluate: () => 'large' }));
    await fiber;
    expect((await ctx.modelSelection.select(models(), signal(), pin)).key).toBe('large');
    await fiber.dispose();
    await expect(ctx.modelSelection.select(models(), signal(), pin)).rejects.toThrow('unavailable');
    expect((await ctx.modelSelection.select(models(), signal())).key).toBe('small');
  });
  it('reauthorizes a retained candidate rather than trusting a prior selection receipt', async () => {
    const ctx = await fixture();
    const f = await evidenceFixture();
    const retained = await ctx.modelSelection.select(models(), signal());
    let available = models().candidates;
    const port = createSessionModelSelectionPort({
      service: ctx.modelSelection,
      candidates: async () => ({ ...models(), candidates: available }),
      retain: async () => retained
    });
    const request = {
      principal: f.run.input.principal!,
      prompt: 'task',
      role: 'main' as const,
      idempotencyKey: 'admission'
    };
    expect((await port.select(request, signal()))?.key).toBe('small');
    available = available.filter((c) => c.key !== 'small');
    await expect(port.select(request, signal())).rejects.toThrow('retained_candidate_unavailable');
  });
  it('hands a fresh selection to the existing admission authority for binding', async () => {
    const ctx = await fixture();
    const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
    const runStore = new InMemoryRunStore();
    const runs = new AgentRunService({
      store: runStore,
      targets: [],
      authority: 'selection-test',
      scope,
      workerId: 'selection-test'
    });
    const prepare = vi
      .spyOn(runs, 'prepareSessionExecution')
      .mockResolvedValue({ outcome: 'refused', reason: 'binding-authority-fixture' } as never);
    const modelSelection = createSessionModelSelectionPort({
      service: ctx.modelSelection,
      candidates: async () => models(),
      retain: async (_request, decide) => decide()
    });
    const port = createAgentRunSessionExecutionPort({
      runs,
      runStore,
      workspaceId: scope.workspaceId,
      nativeTools: [],
      modelSelection
    });
    const actor = { type: 'human' as const, id: newEntityId(), authorityCeiling: scope };
    await port.preflight({ actor, idempotencyKey: 'fresh-selection', prompt: 'task', plugins: [] });
    expect(prepare.mock.calls[0]?.[0].modelPreference).toBe('small');
    await port.preflight({
      actor,
      idempotencyKey: 'explicit-selection',
      prompt: 'task',
      plugins: [],
      modelId: 'large'
    });
    expect(prepare.mock.calls[1]?.[0].modelPreference).toBe('large');
  });
  it('selects a cheaper eligible candidate but preserves explicit and role choices', async () => {
    const ctx = await fixture();
    expect((await ctx.modelSelection.select(models(), signal())).key).toBe('small');
    expect(
      await ctx.modelSelection.select({ ...models(), explicitKey: 'large' }, signal())
    ).toMatchObject({ key: 'large', reason: 'explicit' });
    expect(
      await ctx.modelSelection.select({ ...models(), preferredKey: 'large' }, signal())
    ).toMatchObject({ key: 'large', reason: 'role' });
  });
  it('retains a cached model when switching would cost more', async () => {
    const ctx = await fixture();
    expect(
      await ctx.modelSelection.select(
        { ...models(), previous: { key: 'large', cachedInputTokens: 1000 } },
        signal()
      )
    ).toMatchObject({ key: 'large', reason: 'cache-retained', estimatedCostMicros: 410 });
  });
  it('keeps unknown pricing distinct from free and refuses unsupported explicit selection', async () => {
    const ctx = await fixture();
    const input = models();
    const candidates = input.candidates.map(({ price: _price, ...candidate }) => candidate);
    expect(await ctx.modelSelection.select({ ...input, candidates }, signal())).toMatchObject({
      key: 'large',
      reason: 'cost-unknown',
      estimatedCostMicros: null
    });
    await expect(
      ctx.modelSelection.select({ ...input, explicitKey: 'small', inputTokens: 9000 }, signal())
    ).rejects.toThrow('required_candidate_unavailable');
  });
  it('never lets a provider invent a candidate or override explicit selection', async () => {
    const ctx = await fixture();
    for (const key of ['external', 'small']) {
      const pin = { id: 'bad', version: key };
      ctx.modelSelection.register({ ...pin, evaluate: () => key });
      await expect(
        ctx.modelSelection.select({ ...models(), explicitKey: 'large' }, signal(), pin)
      ).rejects.toThrow('invalid_result');
    }
  });
  it('does not share strategy registrations across hosts', async () => {
    const a = await fixture(),
      b = await fixture();
    const pin = { id: 'only-a', version: '1' };
    a.modelSelection.register({ ...pin, evaluate: () => 'large' });
    await expect(b.modelSelection.select(models(), signal(), pin)).rejects.toThrow('unavailable');
  });
});

describe('long-task repeated failure evidence', () => {
  it('counts exact failed steps and resets on a success or new user input', () => {
    const session = Session.create(SessionId('failure-fixture'));
    session.append('turn/start', { turn: 1 });
    const append = (step: number, isError = true, name = 'read', denialBoundary?: string) => {
      session.append('step/start', { turn: 1, step });
      const id = ToolCallId(`call-${step}`);
      session.append(
        'assistant/message',
        {
          turn: 1,
          step,
          stream: [],
          message: createAssistantMessage({
            source: { provider: 'test', model: 'test' },
            content: [{ type: 'tool-call', id, name, arguments: '{"path":"missing"}' }]
          })
        },
        { surfaceOp: 'append' }
      );
      session.append('tool/call', {
        turn: 1,
        step,
        callId: id,
        name,
        arguments: '{"path":"missing"}'
      });
      session.append(
        'tool/result',
        {
          turn: 1,
          step,
          ...(denialBoundary
            ? {
                error: {
                  name: 'CapabilityPolicyError',
                  code: 'CAPABILITY_RESOURCE_SCOPE_DENIED',
                  denialBoundary
                }
              }
            : {}),
          message: createToolResultMessage({
            callId: id,
            isError,
            content: [{ type: 'text', text: 'missing' }]
          })
        },
        { surfaceOp: 'append' }
      );
      session.append('step/end', { turn: 1, step });
    };
    append(1);
    append(2);
    append(3);
    expect(repeatedToolFailureSteps(session, 1)).toBe(3);
    expect(runtimePolicyDiagnostics(session).model).toMatchObject({
      requests: 3,
      missingUsageRequests: 3,
      reportedInputTokens: 0
    });
    const boundary = session.seq;
    append(4, false);
    expect(repeatedToolFailureSteps(session, 1)).toBe(0);
    expect(repeatedToolFailureSteps(session, 1, boundary)).toBe(3);
    append(5);
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'try another file' }]
      }),
      { surfaceOp: 'append' }
    );
    expect(repeatedToolFailureSteps(session, 1)).toBe(0);
    append(6, true, 'a.read', 'scope-a');
    append(7, false, 'tools.load');
    append(8, true, 'b.read', 'scope-a');
    append(9, true, 'c.read', 'scope-a');
    expect(repeatedToolFailureSteps(session, 1)).toBe(3);
    append(10, true, 'c.read', 'scope-b');
    expect(repeatedToolFailureSteps(session, 1)).toBe(1);
  });
});

it.each([
  ['ToolArgsError', 'INVALID_ARGS', 'schema'],
  ['DispatchError', 'EXTERNAL_UNKNOWN', 'original operation status'],
  ['CapabilityPolicyError', 'APPLICATION_CALL_DECLARATION_REQUIRED', 'one available next step'],
  ['CapabilityPolicyError', 'CAPABILITY_POLICY_DENIED', 'same permission']
])(
  'supplies corrective context for %s %s while preserving the original error',
  (name, code, cue) => {
    const content = [{ type: 'text' as const, text: 'original failure' }];
    const result = toolResultContext({
      isError: true,
      error: { message: 'original failure', info: { name, code } },
      content
    });
    expect(result).toEqual([...content, { type: 'text', text: expect.stringContaining(cue) }]);
    expect(content).toHaveLength(1);
  }
);

it('records a missing website tab as a tool error and accepts a later observation', async () => {
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  ctx.provide('approval', {
    check: async () => ({ kind: 'allow' }),
    request: async () => 'unavailable'
  });
  let tabAvailable = false;
  ctx.tools.register({
    name: 'observeTestSite',
    description: 'Inspect the selected test tab',
    parameters: { type: 'object' },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'observed' }] },
    async execute() {
      if (!tabAvailable) throw new WebsiteAdmissionError('select');
      return {};
    }
  });
  const observe = (id: string) =>
    ctx.tools.execute({
      callId: ToolCallId(id),
      name: 'observeTestSite',
      arguments: {},
      signal: signal()
    });
  const refused = await observe('no-tab');
  expect(refused).toMatchObject({
    isError: true,
    error: { info: { name: 'WebsiteAdmissionError', code: 'WEBSITE_TAB_REQUIRED' } }
  });
  expect(toolResultContext(refused)).toEqual(refused.content);
  tabAvailable = true;
  expect(await observe('tab-ready')).toMatchObject({ isError: false });
});

const failedCall = (code: string): ToolExecutionFailure => ({
  isError: true,
  error: { message: 'original failure', info: { name: 'DispatchError', code } },
  content: [{ type: 'text', text: 'original failure' }]
});

it('counts consecutive same-tool same-code failures and resets on success or a different code', () => {
  const streak = new ToolFailureStreak();
  for (let index = 1; index <= TOOL_FAILURE_STREAK_LIMIT; index++)
    expect(streak.record('fixture.write', failedCall('EXTERNAL_UNKNOWN'))).toBe(index);
  // A different error code starts its own streak for the same tool.
  expect(streak.record('fixture.write', failedCall('INVALID_ARGS'))).toBe(1);
  // Reaching the limit again after a code change still trips the blocker.
  expect(streak.record('fixture.write', failedCall('INVALID_ARGS'))).toBe(2);
  expect(streak.record('fixture.write', failedCall('INVALID_ARGS'))).toBe(
    TOOL_FAILURE_STREAK_LIMIT
  );
  // A successful call ends the streak; the next failure counts from one.
  expect(streak.record('fixture.write', { isError: false, value: null, content: [] })).toBe(0);
  expect(streak.record('fixture.write', failedCall('EXTERNAL_UNKNOWN'))).toBe(1);
});

it('never counts caller cancellation as a tool failure', () => {
  const streak = new ToolFailureStreak();
  expect(streak.record('fixture.write', failedCall('ABORTED_BEFORE_DISPATCH'))).toBe(0);
  expect(
    streak.record('fixture.write', {
      isError: true,
      error: { message: 'cancelled', info: { name: 'AbortError', code: 'ABORTED' } },
      content: []
    })
  ).toBe(0);
  expect(streak.record('fixture.write', failedCall('EXTERNAL_UNKNOWN'))).toBe(1);
});

it('replaces corrective guidance with the stop hint once the streak trips', () => {
  const content = [{ type: 'text' as const, text: 'original failure' }];
  const corrective = toolResultContext(failedCall('EXTERNAL_UNKNOWN'));
  expect(corrective).toEqual([
    ...content,
    { type: 'text', text: expect.stringContaining('original operation status') }
  ]);
  const blocked = toolResultContext(
    failedCall('EXTERNAL_UNKNOWN'),
    toolFailureStreakGuidance('fixture.write', 'EXTERNAL_UNKNOWN', TOOL_FAILURE_STREAK_LIMIT)
  );
  expect(blocked).toEqual([
    ...content,
    {
      type: 'text',
      text: expect.stringContaining(
        `Tool "fixture.write" has now failed ${TOOL_FAILURE_STREAK_LIMIT} consecutive times`
      )
    }
  ]);
  expect(blocked.at(-1)).toMatchObject({
    text: expect.not.stringContaining('original operation status')
  });
});

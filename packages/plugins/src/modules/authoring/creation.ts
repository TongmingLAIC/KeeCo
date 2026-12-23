import type { Context } from '@keeco/cordis';
import { z } from 'zod';
import {
  keecoCreationKinds,
  keecoCreationEdits,
  type KeeCoCreationCandidate
} from '@keeco/contracts';
import type { BuiltinToolContribution } from '../types.js';
import { ownBuiltinTools } from '../owned-tools.js';
import { creationOperations } from './portable/capabilities/authoring.operations.js';

const kind = z.enum(keecoCreationKinds);
const uuid = z.uuid();
const catalogInput = z.strictObject({
  kind: kind.optional(),
  query: z.string().trim().min(1).max(120).optional(),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(30).default(12)
});
const summary = (candidate: KeeCoCreationCandidate | null) =>
  candidate && {
    id: candidate.id,
    kind: candidate.kind,
    title: candidate.title,
    version: candidate.version,
    baseId: candidate.baseId,
    release: candidate.release,
    ...(candidate.previousId ? { previousId: candidate.previousId } : {}),
    ...(candidate.revisionChanges
      ? { changedFiles: candidate.revisionChanges.map(({ path }) => path) }
      : {}),
    files: candidate.files.map(({ path, text }) => ({ path, characters: text.length })),
    operations: candidate.operations,
    permissions: candidate.permissions,
    dependencies: candidate.dependencies,
    generation: candidate.generation,
    verification: { structure: 'passed', execution: 'not_run' },
    next: '在会话卡片审阅候选。继续修改使用此 id 作为 previousId，省略 baseId。发布由用户确认。'
  };

/** Private authoring only. Actor, session, request identity and lifecycle are host-owned. */
export function ownKeeCoCreationTools(
  ctx: Context,
  options: Parameters<import('../../composition/slots/authoring.workspace.js').CreationTools>[1]
) {
  const tools: BuiltinToolContribution[] = [
    {
      id: 'creation.catalog',
      sideEffect: 'none',
      parallelRead: true,
      display: { provider: 'KeeCo 创作', ...creationOperations['creation.catalog'] },
      description:
        '发现 KeeCo Creation 的创作流程及当前候选。指定 kind 时分页列出可改进的已有资源，可按 query 搜索标题或真实资源 ID。',
      schema: catalogInput,
      async run(input, run) {
        const actor = await options.actor(run);
        const { kind, query, offset, limit } = catalogInput.parse(input);
        const needle = query?.toLowerCase();
        const available = kind
          ? (await options.service.sources(actor, actor.sessionId, kind)).filter(
              ({ title, resourceId }) =>
                !needle ||
                title.toLowerCase().includes(needle) ||
                resourceId.toLowerCase().includes(needle)
            )
          : undefined;
        return {
          current: summary(await options.service.current(actor, actor.sessionId)),
          ...(available
            ? {
                sources: available.slice(offset, offset + limit),
                sourceCount: available.length,
                nextOffset: offset + limit < available.length ? offset + limit : null
              }
            : {}),
          guidance: [
            '保留用户的目标、输入、输出、原始措辞、否定条件及已确认的样例。只问会改变实现或缺失授权的关键信息，其余用可逆默认值继续。',
            '可复用文本方法选择 Skill；有独立职责的助手选择 Agent；确定性步骤选择 Workflow；自定义工具代码或多个资源组合选择 Plugin。用户已指定类型时遵从用户。',
            '明确的新建请求可以直接调用 creation.generate，省略 baseId 和 previousId。改当前草稿时使用真实 previousId，省略 baseId，由宿主继承基线。修改已发布资源时按 kind 查 sources，再 creation.import，首次改进传该工具返回的 baseId。',
            'brief 尽量保留用户原话，只补已经确认的上下文。样例里的值不是默认值或通用规则，不替用户补充字段、期限或副作用。未提供业务样例时由生成器编写验收示例。',
            '仅做明确替换时，路径已知可直接用 creation.read 读取原文和候选身份，然后调用 creation.edit。以成功回执的版本和 changedFiles 汇报，无需再次读取整份文件。涉及行为设计、新增文件或大范围重构时用 creation.generate。',
            '用真实输入检查正常、边界和不适用情形。只有实际调用回执才能证明运行通过；未运行就明确标注。不要把期望输出伪装成测试结果。',
            '若用户只要草稿，生成后停止。检查质量和成本时同时观察结果、调用次数、重复工作与耗时；只改有证据的问题，不循环重写。'
          ]
        };
      }
    },
    {
      id: 'creation.edit',
      sideEffect: 'idempotent',
      display: { provider: 'KeeCo 创作', ...creationOperations['creation.edit'] },
      description:
        '对当前待审阅候选或已发布基线执行精确文本替换。先读取真实原文，每个 find 必须在对应文件中唯一匹配。自动递增根版本并校验，保存待审阅候选，不启动生成模型。',
      schema: z.strictObject({
        kind,
        previousId: uuid.optional().describe('当前待审阅候选的 id。与 baseId 二选一。'),
        baseId: uuid.optional().describe('已发布基线的 id。与 previousId 二选一。'),
        brief: z.string().trim().min(1).max(8000),
        edits: keecoCreationEdits
      }),
      async run(input, run, signal, dispatch) {
        const actor = await options.actor(run);
        if (!dispatch?.callId) throw Error('创作请求缺少宿主调用身份。');
        const candidate = await options.service.generate(
          actor,
          actor.sessionId,
          { ...this.schema.parse(input), requestKey: dispatch.callId },
          signal
        );
        return { candidate: summary(candidate) };
      }
    },
    {
      id: 'creation.read',
      sideEffect: 'none',
      parallelRead: true,
      display: { provider: 'KeeCo 创作', ...creationOperations['creation.read'] },
      description: '读取当前会话候选概要；指定文件路径按字符范围读取真实内容，以便审阅或继续修改。',
      schema: z.strictObject({
        path: z.string().min(1).max(512).optional(),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(24000).default(12000)
      }),
      async run(input, run) {
        const actor = await options.actor(run);
        const parsed = this.schema.parse(input) as { path?: string; offset: number; limit: number };
        const candidate = await options.service.current(actor, actor.sessionId);
        if (!parsed.path) return { candidate: summary(candidate) };
        if (!candidate) throw Error('当前会话没有创作候选。');
        const file = candidate.files.find((file) => file.path === parsed.path);
        if (!file) throw Error('当前候选没有此文件，请先读取候选概要中的真实路径。');
        const end = Math.min(file.text.length, parsed.offset + parsed.limit);
        return {
          candidateId: candidate.id,
          kind: candidate.kind,
          version: candidate.version,
          published: !!candidate.release,
          path: file.path,
          text: file.text.slice(parsed.offset, end),
          offset: parsed.offset,
          totalCharacters: file.text.length,
          nextOffset: end < file.text.length ? end : null
        };
      }
    },
    {
      id: 'creation.import',
      sideEffect: 'idempotent',
      display: { provider: 'KeeCo 创作', ...creationOperations['creation.import'] },
      description:
        '把 creation.catalog 返回的真实资源版本作为改进基线。不会改动或发布原资源。返回 baseId，用于 creation.generate。',
      schema: z.strictObject({ kind, resourceId: z.string().min(1).max(256), revisionId: uuid }),
      async run(input, run) {
        const actor = await options.actor(run);
        const candidate = await options.service.importSource(actor, actor.sessionId, input);
        return { baseId: candidate.id, candidate: summary(candidate) };
      }
    },
    {
      id: 'creation.generate',
      sideEffect: 'idempotent',
      executionTimeoutMs: 600_000,
      display: { provider: 'KeeCo 创作', ...creationOperations['creation.generate'] },
      description:
        '根据原始业务需求创建或改进 Skill、Agent、Plugin、Workflow，保存结构已校验的会话候选。这个操作会调用生成模型。只有明确原文替换时使用 creation.edit。',
      schema: z.strictObject({
        kind,
        brief: z
          .string()
          .trim()
          .min(1)
          .max(8000)
          .describe('保留用户原话和已确认约束。只补必要上下文；不扩写需求或自行补充业务规则。'),
        baseId: uuid
          .nullable()
          .optional()
          .describe(
            '仅首次改进已发布资源时传 creation.import 返回的 UUID。新建或继续草稿时省略此字段。'
          ),
        previousId: uuid
          .optional()
          .describe('继续修改当前待审阅候选时填写 creation.read 返回的 id。')
      }),
      async run(input, run, signal, dispatch) {
        const actor = await options.actor(run);
        if (!dispatch?.callId) throw Error('创作请求缺少宿主调用身份。');
        const candidate = await options.service.generate(
          actor,
          actor.sessionId,
          { ...input, requestKey: dispatch.callId },
          signal
        );
        return { candidate: summary(candidate) };
      }
    }
  ];
  return ownBuiltinTools(ctx, tools);
}

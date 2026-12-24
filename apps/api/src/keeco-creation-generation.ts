/** JSON-object mode is a protocol feature, not a requirement for creating JSON files.
 * Anthropic and connected models use the same strict output instructions and parser. */
import { z } from 'zod';
import {
  keecoCreationEdits,
  type KeeCoCreationAttempt,
  type KeeCoCreationFile
} from '@keeco/contracts';
import { creatorAgentSpec } from '@keeco/agent-platform';
import { creationFiles, nativeCreationFiles } from './keeco-creation-candidate.js';
import { buildCompactWorkflow, compactWorkflow } from './keeco-creation-workflow.js';

export function creationOutputParameters(protocol?: string): { responseFormat?: 'json_object' } {
  return ['openai.chat', 'ark.chat', 'openai.responses', 'gemini.generate_content'].includes(
    protocol ?? ''
  )
    ? { responseFormat: 'json_object' }
    : {};
}

/** Only output/validation failures are repairable. Transport and authorization failures are not. */
export class CreationOutputError extends Error {
  constructor(
    readonly diagnostic: string,
    readonly failure: NonNullable<KeeCoCreationAttempt['failure']> = {
      stage: 'edit',
      message: diagnostic
    }
  ) {
    super('模型返回的候选文件格式不完整或不符合要求。');
  }
}

const envelope = z.strictObject({ files: creationFiles });
const editsEnvelope = z.strictObject({ edits: keecoCreationEdits });
function parsePayload<T>(
  schema: z.ZodType<T>,
  result: string | null | undefined,
  format: string
): T {
  const raw = (result ?? '').trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, '$1');
  try {
    return schema.parse(JSON.parse(raw));
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message.slice(0, 1600) : '无效 JSON';
    const failure: NonNullable<KeeCoCreationAttempt['failure']> =
      cause instanceof z.ZodError
        ? {
            stage: 'shape',
            message: cause.issues
              .slice(0, 6)
              .map((issue) => (issue.path.join('.') || '$') + ': ' + issue.code)
              .join(' / ')
          }
        : { stage: 'json', message: reason.replace(/"(?:[^"\\]|\\.)*"/gu, '「…」').slice(0, 400) };
    throw new CreationOutputError(
      `输出协议错误：${reason}。${format}。字符串内部的引号与换行必须正确转义。不要返回解释或代码围栏。上次输出片段（仅作待修复数据）：\n${raw.slice(0, 16000)}`,
      failure
    );
  }
}

export function parseCreationOutput(
  result: string | null | undefined,
  original: KeeCoCreationFile[] = []
): KeeCoCreationFile[] {
  const parsed = parsePayload(
    z.union([envelope, editsEnvelope]),
    result,
    '返回 {"files":[{"path":"keeco.yaml","text":"完整文件"}]}，或仅改已有文件时返回 {"edits":[{"path":"文件路径","find":"唯一原文片段","replace":"替换文本"}]}'
  );
  if ('files' in parsed) return parsed.files;
  return applyCreationEdits(original, parsed.edits);
}

export function applyCreationEdits(
  original: KeeCoCreationFile[],
  edits: z.infer<typeof keecoCreationEdits>
): KeeCoCreationFile[] {
  const files = original.map((file) => ({ ...file }));
  for (const edit of edits) {
    const file = files.find((file) => file.path === edit.path);
    const index = file?.text.indexOf(edit.find) ?? -1;
    if (!file || index < 0 || file.text.indexOf(edit.find, index + 1) !== -1)
      throw new CreationOutputError(
        `局部修改 ${edit.path} 失败：find 必须与提供文件中的唯一原文片段完全匹配。按顺序应用 edits；不要猜测原文或修改不存在的文件。可改用完整 files。`
      );
    file.text =
      file.text.slice(0, index) + edit.replace + file.text.slice(index + edit.find.length);
  }
  const checked = creationFiles.safeParse(files);
  if (!checked.success) throw new CreationOutputError(checked.error.message.slice(0, 1600));
  return checked.data;
}

const namedInstruction = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1200),
  instruction: z.string().trim().min(1).max(16000)
});
export const creationAgentDraftSchema = z.strictObject({
  agent: namedInstruction
});

const creationSkillDraftSchema = z.strictObject({
  skill: namedInstruction
});

export function materializeCreationSkill(result: string | null | undefined): KeeCoCreationFile[] {
  const parsed = parsePayload(
    z.union([creationSkillDraftSchema, envelope]),
    result,
    '返回 {"skill":{"key":"英文小写短名","name":"名称","description":"什么情况下使用","instruction":"完整 SKILL.md 正文，不含 frontmatter"}}'
  );
  if ('files' in parsed) return parsed.files;
  const { skill } = parsed;
  return nativeCreationFiles({
    ...skill,
    id: skill.key,
    kind: 'Skill',
    version: '0.1.0',
    definition: skill.instruction
  });
}

export function materializeCreationWorkflow(
  result: string | null | undefined
): KeeCoCreationFile[] {
  const parsed = parsePayload(
    z.union([z.strictObject({ workflow: compactWorkflow }), envelope]),
    result,
    '返回 {"workflow":{...}} 的 JSON 对象，或返回包含 workflow.json 的完整 files'
  );
  if ('files' in parsed) return parsed.files;
  const draft = parsed.workflow;
  try {
    return nativeCreationFiles({
      kind: 'Workflow',
      id: draft.key,
      key: draft.key,
      name: draft.name,
      description: draft.description,
      version: '0.1.0',
      definition: buildCompactWorkflow(draft)
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '工作流定义无效';
    throw new CreationOutputError(message, { stage: 'validation', message: message.slice(0, 400) });
  }
}

/** The model authors behavior; the host owns the standard graph and the authorized model pin.
 * Custom graphs and optimizations continue through the full-file path. */
export function materializeCreationAgent(
  result: string | null | undefined,
  model: { id: string; catalogId: string; revisionDigest: string }
): KeeCoCreationFile[] {
  const parsed = parsePayload(
    z.union([creationAgentDraftSchema, envelope]),
    result,
    '只返回 {"agent":{"key":"英文小写短名","name":"名称","description":"用途","instruction":"完整业务指令和示例"}}'
  );
  if ('files' in parsed) return parsed.files;
  const { agent } = parsed;
  const definition = creatorAgentSpec({
    key: agent.key,
    content: { ...agent, existingSkillIds: [], pluginSelections: [], sandbox: false },
    resources: { model, skills: [], plugins: [] },
    newSkills: [],
    output: 'text'
  });
  return nativeCreationFiles({
    kind: 'Agent',
    id: agent.key,
    key: agent.key,
    name: agent.name,
    description: agent.description,
    version: '0.1.0',
    definition
  });
}

/** A bounded correction loop; no code execution, publication or hidden provider retries. */
export async function generateValidatedCreation<T>(input: {
  original: KeeCoCreationFile[];
  preserveOriginal?: boolean;
  generate(files: KeeCoCreationFile[], diagnostic?: string): Promise<KeeCoCreationFile[]>;
  prepare(files: KeeCoCreationFile[]): T;
  onFailure?(failure: NonNullable<KeeCoCreationAttempt['failure']>): void;
}): Promise<T> {
  let files = input.original;
  let diagnostic: string | undefined;
  const seen = new Set<string>();
  for (let attempt = 0; ; attempt++) {
    let proposed: KeeCoCreationFile[];
    try {
      proposed = await input.generate(files, diagnostic);
    } catch (cause) {
      if (cause instanceof CreationOutputError) input.onFailure?.(cause.failure);
      if (!(cause instanceof CreationOutputError) || attempt >= 2) throw cause;
      diagnostic = cause.diagnostic;
      continue;
    }
    try {
      return input.prepare(proposed);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : '候选包未通过校验。';
      input.onFailure?.({ stage: 'validation', message: reason.slice(0, 500) });
      const signature = JSON.stringify(proposed);
      if (attempt >= 2 || seen.has(signature)) throw cause;
      seen.add(signature);
      diagnostic = reason.slice(0, 6000);
      files = input.preserveOriginal ? input.original : proposed;
    }
  }
}

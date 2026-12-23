import { toModelMessageRole } from '@keeco/shared/messageRole';
import type { ValueSchema } from '@keeco/contracts/graph-definition';
import type { PlatformJsonValue, WorkflowExecutionResultOutputView } from '@keeco/shared/api';

const PROMPT_FIELD_CANDIDATES = [
  'question',
  'prompt',
  'message',
  'input',
  'content',
  'query',
  'text',
  'instruction'
] as const;

const ANSWER_FIELD_CANDIDATES = [
  'content',
  'answer',
  'text',
  'response',
  'message',
  'result',
  'output'
] as const;

export interface WorkflowDebugConversationContract {
  schema: ValueSchema;
  promptField?: string;
  historyField?: string;
}

export interface WorkflowDebugConversationHistoryItem {
  role: 'user' | 'agent';
  content: string;
}

export function resolveWorkflowDebugConversationContract(
  schema: ValueSchema | undefined
): WorkflowDebugConversationContract | undefined {
  if (!schema) return undefined;
  if (schema.type === 'string') return { schema };
  if (schema.type !== 'object') return undefined;

  const promptField = PROMPT_FIELD_CANDIDATES.find((candidate) =>
    schema.properties.some(
      (property) => property.name === candidate && property.schema.type === 'string'
    )
  );
  if (!promptField) return undefined;

  const historyField = schema.properties.some(
    (property) => property.name === 'history' && property.schema.type === 'array'
  )
    ? 'history'
    : undefined;
  return { schema, promptField, historyField };
}

export function buildWorkflowDebugConversationPayload(
  contract: WorkflowDebugConversationContract,
  basePayload: unknown,
  prompt: string,
  history: readonly WorkflowDebugConversationHistoryItem[]
): unknown {
  const question = prompt.trim();
  if (contract.schema.type === 'string') return question;

  const payload = isRecord(basePayload) ? { ...basePayload } : {};
  if (contract.promptField) payload[contract.promptField] = question;
  if (contract.historyField && history.length > 0) {
    payload[contract.historyField] = history
      .map(({ role, content }) => ({ role: toModelMessageRole(role), content: content.trim() }))
      .filter(({ content }) => content);
  }
  return payload;
}

export function workflowDebugConversationAnswer(
  outputs: readonly WorkflowExecutionResultOutputView[]
): string | undefined {
  // Runtime results may contain both the explicit Output node and the End
  // node. Their transport order is stable by node ID rather than semantic
  // priority, so an End payload can appear first and still contain the
  // original prompt. Prefer the workflow's declared data exit; only use End
  // as a compatibility fallback for legacy workflows without a text Output.
  for (const nodeKind of ['Output', 'End'] as const) {
    for (const output of outputs) {
      if (output.nodeKind !== nodeKind) continue;
      const answer = answerText(output.payload);
      if (answer) return answer;
    }
  }
  return undefined;
}

function answerText(value: PlatformJsonValue, depth = 0): string | undefined {
  if (typeof value === 'string') return value.trim() || undefined;
  if (!isRecord(value) || depth > 2) return undefined;

  for (const field of ANSWER_FIELD_CANDIDATES) {
    const candidate = value[field];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  for (const field of ANSWER_FIELD_CANDIDATES) {
    const candidate = value[field];
    if (candidate === undefined || candidate === null) continue;
    const nested = answerText(candidate as PlatformJsonValue, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

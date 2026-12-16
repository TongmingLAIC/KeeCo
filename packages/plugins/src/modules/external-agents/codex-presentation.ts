import type { ExternalAgentActivity } from '@keeco/contracts';
import type { RpcObject } from './rpc.js';
import { boundedUtf16 } from './bounded-utf16.js';
const object = (value: unknown): RpcObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as RpcObject) : {};

const TEXT_LIMIT = 128_000;
const TOOL_LIMIT = 24_000;
const bounded = (value: unknown, limit = TOOL_LIMIT): string => boundedUtf16(value, limit);
const visibleContent = (value: unknown): unknown =>
  Array.isArray(value)
    ? value
        .map((part) =>
          typeof part === 'string'
            ? part
            : object(part).type === 'text' || object(part).type === 'inputText'
              ? object(part).text
              : '[非文本内容]'
        )
        .join('\n')
    : value;
const titles: Record<string, string> = {
  commandExecution: '执行命令',
  fileChange: '修改文件',
  mcpToolCall: '调用工具',
  dynamicToolCall: '调用工具',
  webSearch: '搜索网页',
  imageView: '查看图片',
  imageGeneration: '生成图片',
  collabAgentToolCall: '协作任务',
  plan: '更新方案'
};

/** One bounded ordered fold per peer turn. Contains presentation facts only. */
export class CodexPresentation {
  readonly items = new Map<string, ExternalAgentActivity>();
  private readonly completed = new Set<string>();
  private readonly reasoning = new Map<string, Map<number, string>>();
  private ended = false;
  constructor(
    readonly threadId: string,
    readonly turnId: string
  ) {}

  private put(value: ExternalAgentActivity): ExternalAgentActivity[] {
    if (!this.items.has(value.itemRef) && this.items.size >= 1024)
      throw new Error('external_agent_event_limit');
    const prior = this.items.get(value.itemRef);
    if (JSON.stringify(prior) === JSON.stringify(value)) return [];
    this.items.set(value.itemRef, value);
    return [value];
  }

  consume(method: string, params: RpcObject): ExternalAgentActivity[] {
    if (this.ended || params.threadId !== this.threadId || params.turnId !== this.turnId) return [];
    if (method === 'turn/plan/updated') {
      if (!Array.isArray(params.plan)) return [];
      const steps: NonNullable<ExternalAgentActivity['steps']> = [];
      for (const raw of params.plan.slice(0, 50)) {
        const step = object(raw);
        if (
          typeof step.step !== 'string' ||
          !['pending', 'inProgress', 'in_progress', 'completed'].includes(String(step.status))
        )
          continue;
        steps.push({
          text: bounded(step.step, 2000),
          status:
            step.status === 'inProgress'
              ? 'in_progress'
              : (step.status as 'pending' | 'in_progress' | 'completed')
        });
      }
      return this.put({
        threadId: this.threadId,
        turnId: this.turnId,
        itemRef: 'turn-plan',
        kind: 'plan',
        status:
          steps.length > 0 && steps.every((step) => step.status === 'completed')
            ? 'succeeded'
            : 'running',
        text: bounded(params.explanation, 4000),
        steps,
        truncated: params.plan.length > 50
      });
    }
    if (method === 'item/started' || method === 'item/completed')
      return this.item(object(params.item), method === 'item/completed');
    const id = typeof params.itemId === 'string' ? params.itemId : '';
    if (!id || id.length > 512 || this.completed.has(id)) return [];
    const previous = this.items.get(id);
    const delta = typeof params.delta === 'string' ? params.delta : '';
    if (!delta) return [];
    if (
      method === 'item/agentMessage/delta' ||
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/plan/delta'
    ) {
      const kind = method === 'item/reasoning/summaryTextDelta' ? 'reasoning' : 'message';
      let value = (previous?.text ?? '') + delta;
      if (kind === 'reasoning') {
        const parts = this.reasoning.get(id) ?? new Map<number, string>();
        const index = Number.isSafeInteger(params.summaryIndex) ? Number(params.summaryIndex) : 0;
        if (index < 0 || index >= 128) return [];
        parts.set(index, bounded((parts.get(index) ?? '') + delta, TEXT_LIMIT));
        this.reasoning.set(id, parts);
        value = [...parts]
          .sort(([a], [b]) => a - b)
          .map(([, text]) => text)
          .join('\n\n');
      }
      return this.put({
        ...previous,
        threadId: this.threadId,
        turnId: this.turnId,
        itemRef: id,
        kind,
        status: 'running',
        text: bounded(value, TEXT_LIMIT),
        truncated: previous?.truncated || value.length > TEXT_LIMIT,
        ...(method === 'item/plan/delta' ? { phase: 'commentary' as const } : {})
      });
    }
    if (
      method === 'item/commandExecution/outputDelta' ||
      method === 'item/fileChange/outputDelta'
    ) {
      const output = (previous?.output ?? '') + delta;
      return this.put({
        ...previous,
        threadId: this.threadId,
        turnId: this.turnId,
        itemRef: id,
        kind: 'tool',
        status: 'running',
        toolType:
          previous?.toolType ??
          (method.includes('commandExecution') ? 'commandExecution' : 'fileChange'),
        title: previous?.title ?? (method.includes('commandExecution') ? '执行命令' : '修改文件'),
        output: bounded(output),
        truncated: previous?.truncated || output.length > TOOL_LIMIT
      });
    }
    // Raw private reasoning and unknown protocol payloads are not exposed.
    return [];
  }

  item(item: RpcObject, complete = true): ExternalAgentActivity[] {
    const id = typeof item.id === 'string' ? item.id : '';
    if (!id || id.length > 512 || this.completed.has(id)) return [];
    const previous = this.items.get(id);
    const type = String(item.type);
    const base = { threadId: this.threadId, turnId: this.turnId, itemRef: id };
    const nativeStatus = String(item.status ?? '');
    const canceled = ['cancelled', 'canceled', 'interrupted'].includes(nativeStatus);
    const exitCode = Number.isSafeInteger(item.exitCode) ? Number(item.exitCode) : undefined;
    const failed =
      ['failed', 'declined'].includes(String(item.status)) ||
      item.error != null ||
      item.success === false ||
      object(item.result).isError === true ||
      (typeof item.exitCode === 'number' && item.exitCode !== 0);
    const status: ExternalAgentActivity['status'] = !complete
      ? 'running'
      : canceled
        ? 'canceled'
        : failed
          ? 'failed'
          : nativeStatus && !['completed', 'succeeded', 'success'].includes(nativeStatus)
            ? 'unknown'
            : 'succeeded';
    let next: ExternalAgentActivity;
    if (['agentMessage', 'reasoning', 'userMessage', 'plan'].includes(type)) {
      const raw =
        !complete && previous?.text
          ? previous.text
          : type === 'reasoning'
            ? Array.isArray(item.summary)
              ? item.summary.filter((x) => typeof x === 'string').join('\n\n')
              : (previous?.text ?? '')
            : type === 'userMessage'
              ? Array.isArray(item.content)
                ? item.content
                    .filter((x) => object(x).type === 'text')
                    .map((x) => object(x).text)
                    .filter((x) => typeof x === 'string')
                    .join('\n')
                : ''
              : typeof item.text === 'string'
                ? item.text
                : (previous?.text ?? '');
      next = {
        ...previous,
        ...base,
        kind: type === 'reasoning' ? 'reasoning' : type === 'userMessage' ? 'input' : 'message',
        status,
        text: bounded(raw, TEXT_LIMIT),
        truncated: raw.length > TEXT_LIMIT,
        ...(item.phase === 'commentary' || item.phase === 'final_answer'
          ? { phase: item.phase }
          : type === 'plan'
            ? { phase: 'commentary' as const }
            : {})
      };
    } else {
      if (!titles[type]) return [];
      // Only allowlisted user-visible fields; never copy arbitrary peer envelopes.
      const input =
        type === 'commandExecution'
          ? item.command
          : type === 'fileChange'
            ? item.changes
            : (item.arguments ?? item.query ?? item.prompt);
      const output = visibleContent(
        item.aggregatedOutput ??
          item.output ??
          object(item.result).content ??
          item.contentItems ??
          previous?.output
      );
      next = {
        ...previous,
        ...base,
        kind: 'tool',
        status,
        toolType: type,
        ...(complete
          ? {
              result: {
                ...(nativeStatus ? { nativeStatus } : {}),
                ...(exitCode !== undefined ? { exitCode } : {}),
                outcome: canceled
                  ? 'canceled'
                  : nativeStatus === 'declined'
                    ? 'declined'
                    : type === 'commandExecution' &&
                        exitCode !== undefined &&
                        exitCode !== 0 &&
                        item.error == null
                      ? 'nonzero_exit'
                      : failed
                        ? 'error'
                        : status === 'unknown'
                          ? 'unknown'
                          : 'success'
              }
            }
          : {}),
        title:
          type === 'mcpToolCall' && typeof item.tool === 'string'
            ? bounded(item.tool, 120)
            : titles[type],
        input: bounded(input ?? previous?.input),
        output: bounded(output),
        truncated:
          bounded(input, TOOL_LIMIT + 1).length > TOOL_LIMIT ||
          bounded(output, TOOL_LIMIT + 1).length > TOOL_LIMIT ||
          previous?.truncated === true
      };
    }
    if (complete) this.completed.add(id);
    return this.put(next);
  }

  finish(status: 'completed' | 'failed' | 'interrupted' | 'unknown'): ExternalAgentActivity[] {
    this.ended = true;
    const changed: ExternalAgentActivity[] = [];
    for (const item of this.items.values()) {
      if (item.status !== 'running') continue;
      // A successful turn does not prove that an unfinished tool/plan completed.
      const terminal =
        status === 'interrupted' ? 'canceled' : status === 'failed' ? 'failed' : 'unknown';
      changed.push(...this.put({ ...item, status: terminal }));
    }
    changed.push(...this.turn(status, status === 'unknown' ? 'unavailable' : 'current'));
    return changed;
  }

  turn(
    status: string,
    observation: ExternalAgentActivity['observation'] = 'current'
  ): ExternalAgentActivity[] {
    return this.put({
      threadId: this.threadId,
      turnId: this.turnId,
      itemRef: 'turn-state',
      kind: 'turn',
      status:
        status === 'completed'
          ? 'succeeded'
          : status === 'failed'
            ? 'failed'
            : status === 'interrupted'
              ? 'canceled'
              : status === 'inProgress'
                ? 'running'
                : 'unknown',
      observation
    });
  }

  output(): string {
    const messages = [...this.items.values()].filter((item) => item.kind === 'message');
    const final = messages.filter((item) => item.phase === 'final_answer');
    return (final.length ? final : messages.filter((item) => item.phase !== 'commentary'))
      .map((item) => item.text ?? '')
      .join('\n');
  }
}

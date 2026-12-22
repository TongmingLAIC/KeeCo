import type { ExternalAgentActivity as Activity } from '@keeco/contracts';
import { record } from './desktop-rpc.js';
import { boundedUtf16 } from './bounded-utf16.js';

export type PresentationEvent = {
  protocol: 'acp' | 'zcode' | 'a2a' | 'resource';
  value: Record<string, unknown>;
};
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const ref = (v: unknown) => boundedUtf16(str(v), 512);
const bounded = (v: unknown, max = 24000) => boundedUtf16(v, max);
function content(v: unknown): string {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return v == null ? '' : bounded(v, 24001);
  return v
    .map((raw) => {
      const x = record(raw);
      if (x.type === 'content') return content([x.content]);
      if (x.type === 'diff')
        return bounded({ path: x.path, oldText: x.oldText, newText: x.newText });
      return x.type === 'text' || typeof x.text === 'string' ? str(x.text) : '[非文本内容]';
    })
    .join('\n');
}
const toolType = (v: unknown) =>
  ({
    execute: 'commandExecution',
    edit: 'fileChange',
    read: 'fileRead',
    search: 'webSearch',
    Bash: 'commandExecution',
    Write: 'fileChange',
    Edit: 'fileChange',
    Read: 'fileRead',
    Grep: 'fileFind',
    Glob: 'fileFind'
  })[str(v)] ?? 'tool';
const status = (v: unknown): Activity['status'] | undefined =>
  ({
    pending: 'running',
    in_progress: 'running',
    running: 'running',
    completed: 'succeeded',
    success: 'succeeded',
    succeeded: 'succeeded',
    failed: 'failed',
    error: 'failed',
    cancelled: 'canceled',
    canceled: 'canceled'
  })[str(v)] as Activity['status'] | undefined;

/** Protocol-only display fold. Thought/private reasoning payloads are deliberately excluded. */
export class AgentPresentation {
  readonly items = new Map<string, Activity>();
  private changed = new Map<string, Activity>();
  private seen = new Set<string>();
  private sealed = new Set<string>();
  private stream = '';
  private serial = 0;
  private ended = false;
  private claudeMessage = '';
  private blocks = new Map<number, { id: string; type: string }>();
  constructor(
    readonly threadId: string,
    readonly turnId: string
  ) {}
  private put(id: string, value: Partial<Activity> & Pick<Activity, 'kind'>) {
    if (this.ended) return;
    if (!this.items.has(id) && this.items.size >= 1024)
      throw new Error('external_agent_event_limit');
    const next: Activity = {
      threadId: this.threadId,
      turnId: this.turnId,
      itemRef: id,
      status: 'running',
      ...this.items.get(id),
      ...value
    };
    if (JSON.stringify(next) === JSON.stringify(this.items.get(id))) return;
    this.items.set(id, next);
    this.changed.set(id, next);
  }
  take() {
    const result = [...this.changed.values()];
    this.changed.clear();
    return result;
  }
  private boundary() {
    if (this.stream) {
      const item = this.items.get(this.stream);
      if (item)
        this.put(this.stream, { kind: 'message', phase: 'commentary', status: 'succeeded' });
    }
    this.stream = '';
  }
  private message(text: string, id?: string, replace = false) {
    if (!id) id = this.stream || `text:${++this.serial}`;
    if (this.stream && this.stream !== id) this.boundary();
    this.stream = id;
    const previous = this.items.get(id);
    if (!replace && this.sealed.has(id)) return;
    if (replace) this.sealed.add(id);
    const value = replace ? text : (previous?.text ?? '') + text;
    this.put(id, {
      kind: 'message',
      text: bounded(value, 128000),
      status: replace ? 'succeeded' : 'running',
      truncated: value.length > 128000 || previous?.truncated === true
    });
  }
  private tool(id: string, data: Record<string, unknown>) {
    if (!id) return;
    this.boundary();
    const key = `tool:${id}`,
      previous = this.items.get(key);
    const nextStatus = status(data.status);
    if (
      previous &&
      ['succeeded', 'failed', 'canceled'].includes(previous.status) &&
      (!nextStatus || nextStatus === 'running')
    )
      return;
    const output = data.output === undefined ? previous?.output : content(data.output);
    const input = data.input === undefined ? previous?.input : bounded(data.input, 24001);
    this.put(key, {
      kind: 'tool',
      status: nextStatus ?? previous?.status ?? 'running',
      ...(nextStatus && nextStatus !== 'running'
        ? {
            result: {
              nativeStatus: str(data.status),
              outcome:
                nextStatus === 'succeeded'
                  ? ('success' as const)
                  : nextStatus === 'canceled'
                    ? ('canceled' as const)
                    : nextStatus === 'failed'
                      ? ('error' as const)
                      : ('unknown' as const)
            }
          }
        : {}),
      title: bounded(data.title ?? previous?.title ?? '工具活动', 200),
      toolType: data.type ? toolType(data.type) : (previous?.toolType ?? 'tool'),
      input: bounded(input),
      output: bounded(output),
      truncated:
        (input?.length ?? 0) > 24000 ||
        (output?.length ?? 0) > 24000 ||
        previous?.truncated === true
    });
    if (data.title === 'TodoWrite' || data.name === 'TodoWrite') {
      const todos = record(data.input).todos;
      if (Array.isArray(todos))
        this.plan(todos.map((x) => ({ content: record(x).content, status: record(x).status })));
    }
  }
  private plan(entries: unknown) {
    if (!Array.isArray(entries)) return;
    const steps: NonNullable<Activity['steps']> = entries.slice(0, 50).flatMap((raw) => {
      const e = record(raw),
        text = str(e.content ?? e.text ?? e.step);
      if (!text || !['pending', 'in_progress', 'completed'].includes(str(e.status))) return [];
      return [
        { text: bounded(text, 2000), status: e.status as 'pending' | 'in_progress' | 'completed' }
      ];
    });
    this.put('plan', {
      kind: 'plan',
      steps,
      status:
        steps.length && steps.every((x) => x.status === 'completed') ? 'succeeded' : 'running',
      truncated: entries.length > 50
    });
  }
  acp(update: Record<string, unknown>) {
    if (update.sessionUpdate === 'agent_message_chunk' && record(update.content).type === 'text')
      this.message(
        str(record(update.content).text),
        ref(update.messageId) ? `text:${ref(update.messageId)}` : undefined
      );
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      this.tool(ref(update.toolCallId), {
        title: update.title,
        name: record(update._meta)['codebuddy.ai/toolName'],
        type: update.kind,
        status: update.status,
        input: update.rawInput,
        output: update.rawOutput ?? update.content
      });
    if (update.sessionUpdate === 'plan') this.plan(update.entries);
    return this.take();
  }
  claude(message: Record<string, unknown>) {
    if (message.parent_tool_use_id) return []; // Subagent output belongs to its tool, not the main reply.
    if (typeof message.uuid === 'string') {
      if (this.seen.has(message.uuid)) return [];
      if (this.seen.size >= 8192) throw new Error('external_agent_event_limit');
      this.seen.add(message.uuid);
    }
    if (message.type === 'stream_event') {
      const event = record(message.event),
        index = Number(event.index);
      if (event.type === 'message_start') {
        this.claudeMessage = ref(record(event.message).id);
        this.blocks.clear();
      }
      if (event.type === 'content_block_start' && Number.isInteger(index)) {
        const block = record(event.content_block),
          id = ref(block.id) || `${this.claudeMessage}:${index}`;
        this.blocks.set(index, { id, type: str(block.type) });
        if (block.type === 'text') this.message(str(block.text), `text:${id}`);
        if (block.type === 'tool_use')
          this.tool(id, { title: block.name, type: block.name, input: block.input });
      }
      const block = this.blocks.get(index),
        delta = record(event.delta);
      if (
        event.type === 'content_block_delta' &&
        block?.type === 'text' &&
        delta.type === 'text_delta'
      )
        this.message(str(delta.text), `text:${block.id}`);
      // Tool JSON deltas are incomplete; the assistant snapshot supplies the validated full input.
    }
    if (message.type === 'assistant') {
      const body = record(message.message),
        id = ref(body.id) || ref(message.uuid);
      for (const [index, raw] of (Array.isArray(body.content) ? body.content : []).entries()) {
        const block = record(raw);
        if (block.type === 'text') this.message(str(block.text), `text:${id}:${index}`, true);
        if (block.type === 'tool_use')
          this.tool(ref(block.id), { title: block.name, type: block.name, input: block.input });
      }
    }
    if (message.type === 'user') {
      const body = record(message.message);
      for (const raw of Array.isArray(body.content) ? body.content : []) {
        const block = record(raw);
        if (block.type === 'tool_result')
          this.tool(ref(block.tool_use_id), {
            status: block.is_error === true ? 'failed' : 'completed',
            output: block.content
          });
      }
    }
    return this.take();
  }
  zcode(event: Record<string, unknown>) {
    if (typeof event.eventId === 'string') {
      if (this.seen.has(event.eventId)) return [];
      if (this.seen.size >= 8192) throw new Error('external_agent_event_limit');
      this.seen.add(event.eventId);
    }
    const p = record(event.payload);
    if (event.type === 'model.streaming') {
      if (p.kind === 'text_delta')
        this.message(
          str(p.delta),
          ref(p.assistantMessageId) ? `text:${ref(p.assistantMessageId)}` : undefined
        );
      if (['tool_input_start', 'tool_call'].includes(str(p.kind)))
        this.tool(ref(p.toolCallId), { title: p.toolName, type: p.toolName, input: p.input });
    }
    if (event.type === 'tool.updated')
      this.tool(ref(p.toolCallId), {
        title: p.toolName,
        type: p.toolName,
        status:
          p.kind === 'result'
            ? record(p.result).success === false
              ? 'failed'
              : 'completed'
            : p.kind === 'error'
              ? 'failed'
              : 'running',
        input: p.input,
        output:
          p.kind === 'error'
            ? record(p.error).message
            : (record(p.result).output ?? p.result ?? p.outputPreview ?? p.stdoutTail)
      });
    if (event.type === 'session.updated' && Array.isArray(p.todos)) this.plan(p.todos);
    return this.take();
  }
  resource(value: Record<string, unknown>) {
    this.tool(ref(value.id), value);
    const key = `tool:${ref(value.id)}`;
    if (this.items.has(key)) this.put(key, { kind: 'tool', evidence: 'keeco-observed' });
    return this.take();
  }
  a2a(task: Record<string, unknown>) {
    // GetTask is a full snapshot, never a text delta. Repeated polls are idempotent.
    for (const [index, raw] of (Array.isArray(task.artifacts) ? task.artifacts : []).entries()) {
      const artifact = record(raw),
        id = ref(artifact.artifactId ?? artifact.id) || `index:${index}`;
      this.message(content(artifact.parts), `artifact:${id}`, true);
    }
    const message = record(record(task.status).message);
    if (message.role === 'ROLE_AGENT' || message.role === 'agent') {
      const id = ref(message.messageId);
      if (id) this.message(content(message.parts), `status:${id}`, true);
    }
    return this.take();
  }
  event(event: PresentationEvent) {
    return this[event.protocol](event.value);
  }
  finish(
    state: 'completed' | 'failed' | 'interrupted' | 'unknown',
    output = ''
  ): { changes: Activity[]; output: string } {
    if (this.ended) return { changes: [], output };
    const messages = [...this.items.values()].filter((x) => x.kind === 'message');
    const aggregate = messages.map((x) => x.text ?? '').join('');
    const last = this.stream ? this.items.get(this.stream) : messages.at(-1);
    const finalText = last && output === aggregate ? (last.text ?? '') : output;
    if (state === 'completed' && finalText) {
      const id = last?.text === finalText ? last.itemRef : 'result';
      this.boundary();
      this.put(id, {
        kind: 'message',
        phase: 'final_answer',
        text: bounded(finalText, 128000),
        status: 'succeeded',
        truncated: finalText.length > 128000
      });
    }
    for (const item of this.items.values())
      if (item.status === 'running')
        this.put(item.itemRef, {
          kind: item.kind,
          status: state === 'interrupted' ? 'canceled' : state === 'failed' ? 'failed' : 'unknown'
        });
    this.put('turn-state', {
      kind: 'turn',
      observation: state === 'unknown' ? 'unavailable' : 'current',
      status:
        state === 'completed'
          ? 'succeeded'
          : state === 'failed'
            ? 'failed'
            : state === 'interrupted'
              ? 'canceled'
              : 'unknown'
    });
    this.ended = true;
    return { changes: this.take(), output: finalText };
  }
}

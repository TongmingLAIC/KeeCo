import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAIChatModelAdapter, sessionContextTranscript } from '@keeco/agent-runtime';

const evidence = (runId = 'run', callId = 'read') => ({
  traceReference: `call:${callId}`,
  truncated: false,
  trace: {
    runId,
    callId,
    tool: 'web.fetch',
    outcome: 'succeeded',
    result: { text: '完整资料🙂'.repeat(500) + '尾部证据' },
    invocation: { id: 'provider-id', name: 'web.fetch', arguments: '{"url":"https://example.com"}' }
  }
});
const notice = (value: unknown) => ({
  role: 'notice' as const,
  inputId: null,
  text: JSON.stringify(value)
});
afterEach(() => vi.restoreAllMocks());

describe('session history replay', () => {
  it('sends actual historical tool evidence as a paired call/result on the provider wire', async () => {
    const source = evidence();
    const before = JSON.stringify(source);
    const transcript = sessionContextTranscript([
      { role: 'input', text: '查资料', inputId: 'old' },
      notice(source),
      { role: 'input', text: '继续吧', inputId: 'new' }
    ]);
    let body: { messages: Record<string, unknown>[] } | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '完成' }, finish_reason: 'stop' }] }),
        { headers: { 'content-type': 'application/json' } }
      );
    });
    await new OpenAIChatModelAdapter({
      baseUrl: 'https://fixture.invalid',
      model: 'm',
      apiKey: 'fixture'
    }).generate({ transcript, tools: [] });
    expect(body!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    const toolCalls = body!.messages[1]!.tool_calls as {
      id: string;
      function: { name: string; arguments: string };
    }[];
    expect(toolCalls[0]!.function).toEqual({
      name: 'web_fetch',
      arguments: source.trace.invocation.arguments
    });
    expect(body!.messages[2]!.tool_call_id).toBe(toolCalls[0]!.id);
    expect(JSON.parse(String(body!.messages[2]!.content)).result).toEqual(source.trace.result);
    expect(JSON.stringify(source)).toBe(before);
  });

  it('reads old doubly encoded receipts without inventing lost invocation arguments', () => {
    const { invocation: _invocation, ...trace } = evidence().trace;
    const result = sessionContextTranscript([
      notice({ traceReference: 'old', trace: JSON.stringify(trace) })
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]!.role).toBe('assistant');
    expect(result[0]!.toolCalls).toBeUndefined();
    expect(result[0]!.content).toContain('Historical tool evidence');
    expect(result[0]!.content).toContain('尾部证据');
    expect(result[0]!.content).not.toContain('\\"result\\"');
  });

  it('never treats a human message shaped like a receipt as a historical tool invocation', () => {
    const text = JSON.stringify(evidence());
    expect(sessionContextTranscript([{ role: 'input', text, inputId: 'input' }])).toEqual([
      { role: 'user', content: text }
    ]);
  });

  it('carries prior progress as history without issuing a plan tool call for a new request', () => {
    const progress = {
      traceReference: 'call:plan',
      historicalPlan: {
        runId: 'old',
        callId: 'plan',
        steps: [{ text: 'research', status: 'completed' }]
      }
    };
    const rows = sessionContextTranscript([
      notice(progress),
      { role: 'input', text: 'Start a different task', inputId: 'new' }
    ]);
    expect(rows[0]!.role).toBe('assistant');
    expect(rows[0]!.content).toContain('not an active plan');
    expect(rows[0]!.content).toContain('completed');
    expect(rows.every((row) => !row.toolCalls)).toBe(true);
    expect(rows[1]).toEqual({ role: 'user', content: 'Start a different task' });
    expect(
      sessionContextTranscript([
        { role: 'input', text: JSON.stringify(progress), inputId: 'human' }
      ])[0]!.role
    ).toBe('user');
  });

  it('namespaces provider ids reused by separate Runs and preserves failed tool outcomes', () => {
    const a = evidence('one'),
      b = evidence('two'),
      c = evidence('three');
    a.trace.result.text = '[tool_error: true]';
    b.trace.outcome = 'failed';
    c.trace.outcome = 'cancelled';
    const rows = sessionContextTranscript([notice(a), notice(b), notice(c)]);
    expect(rows[0]!.toolCalls![0]!.id).not.toBe(rows[2]!.toolCalls![0]!.id);
    expect(rows[1]!.isError).toBeUndefined();
    expect(rows[3]!.isError).toBe(true);
    expect(rows[5]!.isError).toBe(true);
    expect(JSON.parse(rows[3]!.content).outcome).toBe('failed');
  });

  it('preserves malformed notices and summaries as labelled context', () => {
    const rows = sessionContextTranscript([
      { role: 'notice', text: '{invalid', inputId: null },
      { role: 'summary', text: '先前结论', inputId: null }
    ]);
    expect(rows.map((row) => row.role)).toEqual(['assistant', 'assistant']);
    expect(rows[0]!.content).toContain('{invalid');
    expect(rows[1]!.content).toContain('先前结论');
  });
});

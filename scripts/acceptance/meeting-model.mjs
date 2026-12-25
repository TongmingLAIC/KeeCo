import { callableTools, nativeToolResultJson } from './native-tool-result.mjs';

export { nativeToolResultJson as meetingToolResultJson };

/** Deterministic provider fixture: drives the actual ordinary task tool loop. */
export function meetingModelReply(body, labels = {}) {
  const messages = body.messages ?? [];
  const active = JSON.stringify(messages).includes('meeting.organize');
  const chat = labels.chat ?? '聊天与会议并行正常，已收到当前会议上下文。';
  if (!active || !body.tools?.length) return { content: chat };
  const tools = callableTools(body);
  const tool = (name) =>
    tools.find(
      (entry) => entry.function.name === name.replaceAll('.', '_') || entry.function.name === name
    )?.function.name;
  const parsed = messages
    .filter((message) => message.role === 'tool')
    .map((message) => {
      try {
        const value = JSON.parse(nativeToolResultJson(message.content));
        return value.value ?? value;
      } catch {
        return {};
      }
    });
  const last = parsed.at(-1);
  const page = parsed.findLast(
    (value) => Array.isArray(value.items) && value.section === 'transcript'
  );
  let operation;
  let args;
  let content;
  if (!tool('meeting.transcript.wait') || !tool('meeting.notes.update')) {
    operation = 'tools.load';
    args = { names: ['meeting.transcript.wait', 'meeting.notes.update'] };
  } else if (
    last?.section === 'transcript' &&
    (last.items.length || (last.status === 'ended' && last.processedThrough > 0))
  ) {
    const final = last.status === 'ended';
    operation = 'meeting.notes.update';
    args = {
      expectedRevision: last.revision,
      final: last.status === 'ended',
      through: last.readThrough,
      digest: {
        notes: [
          {
            text: labels.notes ?? (final ? '语音输入测试已进入收尾' : '实时捕捉语音测试重点'),
            sources: [1]
          }
        ],
        overview: [{ text: '讨论语音输入测试', sources: [1] }],
        decisions: [{ text: '先完成语音输入测试', sources: [1] }],
        actions: [{ text: '完成语音输入测试', owner: '待确认', due: '待确认', sources: [1] }],
        requirements: [{ text: '支持离线回放', sources: [1] }],
        issues: [{ text: '配置保存失败，原因待查', sources: [1] }],
        risks: [{ text: '配置故障可能影响明天录音', sources: [1] }],
        questions: [{ text: '确认离线回放格式', sources: [1] }]
      }
    };
  } else if (
    last?.final === true ||
    (last?.status === 'ended' && !last.items?.length) ||
    last?.status === 'interrupted'
  ) {
    return { content: '会议记录已更新。', page };
  } else {
    operation = 'meeting.transcript.wait';
    args = { after: page?.readThrough ?? 0 };
    if (
      page &&
      messages.some(
        (message) =>
          message.role === 'user' &&
          /请简短说明|根据会议资料继续回答/.test(JSON.stringify(message.content))
      ) &&
      !messages.some(
        (message) => message.role === 'assistant' && JSON.stringify(message.content).includes(chat)
      )
    )
      content = chat;
  }
  return {
    content,
    page,
    tool_calls: [
      {
        id: `meeting-${messages.length}-${operation}`,
        type: 'function',
        function: { name: tool(operation), arguments: JSON.stringify(args) }
      }
    ]
  };
}

export function sendMeetingModelReply(
  response,
  body,
  message,
  usage = { prompt_tokens: 50, completion_tokens: 40, total_tokens: 90 }
) {
  const finish = message.tool_calls ? 'tool_calls' : 'stop';
  const { page: _page, ...output } = message;
  if (body.stream) {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const delta = {
      ...output,
      ...(output.tool_calls
        ? { tool_calls: output.tool_calls.map((call, index) => ({ ...call, index })) }
        : {})
    };
    response.end(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`
    );
  } else {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', ...output }, finish_reason: finish }],
        usage
      })
    );
  }
}

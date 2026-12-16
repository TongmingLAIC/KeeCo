function usageOf(value) {
  const counts = value?.tokens ?? value?.billed_units;
  if (!counts) return {};
  const { input_tokens: prompt_tokens, output_tokens: completion_tokens } = counts;
  return {
    usage: { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens }
  };
}
function finish(reason) {
  if (reason === 'TOOL_CALL') return 'tool_calls';
  if (reason === 'MAX_TOKENS') return 'length';
  if (reason === 'COMPLETE' || reason === 'STOP_SEQUENCE') return 'stop';
  throw Error('Chat not completed');
}

globalThis.request = function ({ model, body, stream }) {
  const request = { model, messages: body.messages, stream };
  for (const field of [
    'tools',
    'tool_choice',
    'response_format',
    'temperature',
    'seed',
    'frequency_penalty',
    'presence_penalty',
    'documents',
    'safety_mode',
    'thinking'
  ])
    if (body[field] !== undefined) request[field] = body[field];
  if (body.top_p !== undefined) request.p = body.top_p;
  if (body.stop) request.stop_sequences = [body.stop].flat();
  const max = body.max_completion_tokens ?? body.max_tokens;
  if (max) request.max_tokens = max;
  return request;
};

globalThis.response = function ({ model, body }) {
  const message = {
    role: 'assistant',
    content: (body.message.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('')
  };
  if (body.message.tool_calls) message.tool_calls = body.message.tool_calls;
  return {
    body: {
      ...(body.id && { id: body.id }),
      model,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason: finish(body.finish_reason) }],
      ...usageOf(body.usage)
    }
  };
};

globalThis.event = function ({ model, data }) {
  if (data === '[DONE]') return { data };
  const event = JSON.parse(data);
  const message = event.delta?.message;
  const frame = { index: 0, delta: {}, finish_reason: null };
  if (event.type === 'content-delta') frame.delta.content = message.content.text;
  else if (event.type === 'tool-call-start' || event.type === 'tool-call-delta')
    frame.delta.tool_calls = [{ ...message.tool_calls, index: event.index }];
  else if (event.type === 'message-end') frame.finish_reason = finish(event.delta.finish_reason);
  else if (event.type === 'error') throw Error('Chat interrupted');
  else return { skip: true };
  return {
    data: {
      model,
      object: 'chat.completion.chunk',
      choices: [frame],
      ...usageOf(event.delta?.usage)
    }
  };
};

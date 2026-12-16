globalThis.request = function ({ protocol, operation, body, model }) {
  if (operation === 'model.content.tokens') return { contents: body.contents };
  if (operation === 'model.image.predict')
    return { instances: body.instances, parameters: body.parameters ?? {} };
  if (protocol === 'model.extension') {
    if (
      (typeof body.input !== 'string' && !Array.isArray(body.input)) ||
      body.agent ||
      body.background ||
      body.stream
    )
      throw Error();
    return { ...body, model };
  }
  if (protocol === 'openai.audio.speech') {
    if (!body.input || (body.response_format && body.response_format !== 'wav')) throw Error();
    const text = { type: 'text', text: body.input };
    if (body.instructions)
      text.annotations = [{ type: 'speech_metadata', style: body.instructions }];
    return {
      model,
      input: [{ type: 'user_input', content: [text] }],
      response_format: { type: 'audio' },
      generation_config: { speech_config: body.speech_config ?? [{ voice: body.voice || 'Kore' }] }
    };
  }
  if (
    !body.prompt ||
    body.mask ||
    (body.n && Number(body.n) !== 1) ||
    (body.response_format && body.response_format !== 'b64_json')
  )
    throw Error();
  const content = [{ type: 'text', text: body.prompt }];
  if (protocol === 'openai.images.edits') {
    for (const file of [].concat(body.image ?? body['image[]'])) {
      if (!file?.data || !file.mediaType.startsWith('image/')) throw Error();
      content.push({ type: 'image', mime_type: file.mediaType, data: file.data });
    }
  }
  const ratio = {
    '1024x1024': '1:1',
    '1536x1024': '3:2',
    '1024x1536': '2:3',
    '1280x720': '16:9',
    '720x1280': '9:16'
  }[body.size];
  if (body.size && body.size !== 'auto' && !ratio) throw Error();
  return {
    model,
    input: [{ type: 'user_input', content }],
    response_format: { type: 'image', ...(ratio && { aspect_ratio: ratio }), ...body.image_config }
  };
};
globalThis.response = function ({ protocol, operation, body }) {
  if (body.error || body.status === 'failed') throw Error();
  const usage = body.usage;
  const stats =
    usage &&
    Number.isInteger(usage.total_input_tokens) &&
    Number.isInteger(usage.total_output_tokens)
      ? {
          usage: {
            prompt_tokens: usage.total_input_tokens,
            completion_tokens: usage.total_output_tokens
          }
        }
      : {};
  if (protocol === 'model.extension') {
    if (operation === 'model.content.tokens' && !Number.isSafeInteger(body.totalTokens))
      throw Error();
    if (
      (operation === 'model.interact' || operation === 'model.audio.music') &&
      !body.steps &&
      !body.outputs
    )
      throw Error();
    return { body, ...stats };
  }
  const outputs =
    body.outputs ??
    body.steps?.filter((s) => s.type === 'model_output').flatMap((s) => s.content) ??
    [];
  if (protocol === 'openai.audio.speech') {
    const audio = outputs.find((c) => c.type === 'audio' && c.data);
    const mime = audio.mime_type?.split(';')[0]?.toLowerCase();
    return {
      body: {
        mediaType: mime === 'audio/l16' ? 'audio/pcm' : mime || 'audio/wav',
        data: audio.data
      },
      ...stats
    };
  }
  const data = outputs
    .filter((c) => c.type === 'image' && c.data)
    .map((c) => ({ b64_json: c.data, ...(c.mime_type && { mime_type: c.mime_type }) }));
  if (!data.length) throw Error();
  return { body: { data }, ...stats };
};

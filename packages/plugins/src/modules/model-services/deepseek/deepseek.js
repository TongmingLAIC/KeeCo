globalThis.request = function ({ model, protocol, operation, body }) {
  if (protocol === 'model.realtime') {
    if (body.type === 'open') return { type: 'skip' };
    if (body.type === 'finish') return { type: 'json', data: { event: 'finish_text' } };
    if (body.type !== 'json' || typeof body.data.text !== 'string' || !body.data.text)
      throw Error('Expected text');
    return { type: 'json', data: { event: 'text', text: body.data.text } };
  }
  if (protocol === 'openai.audio.speech') {
    const voice_id = body.voice ?? 'stella';
    const format = body.response_format ?? 'wav';
    if (!['stella', 'tide'].includes(voice_id) || !['wav', 'pcm'].includes(format))
      throw Error('Expected a DeepSeek voice and WAV or PCM audio');
    return {
      text: body.input,
      voice_id,
      format,
      ...(typeof body.filter_markdown === 'boolean' && { filter_markdown: body.filter_markdown })
    };
  }
  if (protocol === 'openai.audio.transcriptions') {
    if (!body.file?.data || body.file.data.length > 11184812)
      throw Error('Expected a WAV or Ogg file up to 8 MiB');
    return { file: body.file };
  }
  if (operation === 'model.deepseek.ocr') {
    const ext =
      {
        'application/msword': 'doc',
        'application/vnd.ms-powerpoint': 'ppt',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx'
      }[body.file.mediaType] ?? body.file.mediaType.split('/')[1];
    return { purpose: 'text_recognition', file: { name: 'document.' + ext, ...body.file } };
  }
  if (operation === 'model.deepseek.fim') return { model, ...body, stream: false };
  if (operation === 'model.deepseek.prefix') {
    const { prefix, messages, ...settings } = body;
    return {
      model,
      ...settings,
      stream: false,
      messages: [...messages, { role: 'assistant', content: prefix, prefix: true }]
    };
  }
  if (operation === 'model.deepseek.search') return body;
  if (operation === 'model.deepseek.fetch' && /^https?:\/\//i.test(body.url)) return body;
  throw Error('Invalid DeepSeek request');
};

globalThis.response = function ({ protocol, operation, body }) {
  if (protocol === 'model.realtime') {
    if (body.type === 'binary') return body;
    if (body.data?.event === 'finish' && body.data.code === 'success') return { type: 'close' };
    throw Error('DeepSeek speech stream failed');
  }
  if (protocol === 'openai.audio.transcriptions' && typeof body.text === 'string')
    return {
      body: {
        text: body.text,
        ...(Number.isFinite(body.duration_ms) && { duration: body.duration_ms / 1000 })
      }
    };
  if (operation === 'model.deepseek.ocr') {
    const pages = body.pages.map(({ index, text, finish_reason }) => ({
      index,
      text,
      ...(finish_reason && { finish_reason })
    }));
    return {
      body: { pages },
      ...(body.usage && {
        usage: {
          prompt_tokens: body.usage.input_tokens,
          completion_tokens: body.usage.output_tokens
        }
      })
    };
  }
  if (operation === 'model.deepseek.search')
    return {
      body: {
        results: body.results.map(({ url, title, snippet, summary, content }) => ({
          url,
          title,
          ...(snippet != null && { snippet }),
          ...(summary != null && { summary }),
          ...(content != null && { content })
        }))
      }
    };
  if (operation === 'model.deepseek.fetch')
    return { body: { title: body.title, content: body.content } };
  if (operation === 'model.deepseek.fim' || operation === 'model.deepseek.prefix')
    return {
      body: { text: body.choices[0].text ?? body.choices[0].message.content },
      ...(body.usage && { usage: body.usage })
    };
  throw Error('Invalid DeepSeek response');
};

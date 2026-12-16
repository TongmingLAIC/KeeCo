globalThis.request = function ({ model, body, protocol, operation }) {
  if (operation === 'model.tokenhub.hi3d') {
    if (/[^a-zA-Z0-9+/=]/.test(body.image_base64)) throw Error('Expected a base64 image');
    return { model, image_base64: body.image_base64, request_type: body.request_type ?? 3 };
  }
  if (protocol === 'multimodal.embeddings') {
    if (
      body.input.length !== 1 ||
      body.dimensions ||
      body.task ||
      body.encoding_format === 'base64'
    )
      throw Error('Expected one fusion group');
    const item = body.input[0];
    const input = (item.type === 'multimodal' ? item.content : [item]).map((part) => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      if (!['video', 'image'].includes(part.type) || part.source.type !== 'base64')
        throw Error('Invalid media');
      const type = part.type + '_url';
      return {
        type,
        [type]: { url: 'data:' + part.source.media_type + ';base64,' + part.source.data }
      };
    });
    return { model, input, encoding_format: 'float' };
  }
  if (operation === 'model.tokenhub.tts')
    return {
      model,
      text: body.text,
      voice_setting: { voice_id: body.voice },
      stream: false,
      output_format: 'url'
    };
  if (operation === 'model.tokenhub.music')
    return { model, prompt: body.prompt, lyrics: body.lyrics, output_format: 'url' };
  const { prompt, size, image, mask, response_format, n } = body;
  if (mask || (n != null && Number(n) !== 1) || (response_format && response_format !== 'url'))
    throw Error('Unsupported image parameters');
  const images =
    protocol === 'openai.images.edits'
      ? [image ?? body['image[]']].flat().map((file) => {
          if (!['image/jpeg', 'image/png'].includes(file.mediaType) || !file.data)
            throw Error('Invalid image');
          return 'data:' + file.mediaType + ';base64,' + file.data;
        })
      : [];
  if (images.length > 3) throw Error('Too many reference images');
  return {
    model,
    prompt,
    ...(size && size !== 'auto' && { size }),
    ...(images.length && { images })
  };
};
globalThis.poll = function ({ model, pending }) {
  return { model, id: pending.id };
};
globalThis.response = function ({ body, protocol, operation, pending }) {
  if (operation === 'model.tokenhub.hi3d') {
    if (body.error || (pending && body.id && pending.id !== body.id))
      throw Error('Hi3D request failed');
    if (['queued', 'processing'].includes(body.status)) {
      const id = pending?.id ?? body.id;
      if (typeof id !== 'string' || !id) throw Error('Missing Hi3D task');
      return { pending: { id } };
    }
    if (body.status !== 'completed') throw Error('Hi3D task failed');
    const { url, cover_url } = body.data;
    return { body: { url, ...(cover_url && { cover_url }) } };
  }
  if (protocol === 'multimodal.embeddings') {
    if (body.data?.length !== 1 || !body.data[0].embedding?.length) throw Error('Missing vector');
    return { body };
  }
  if (protocol === 'model.extension') {
    if (body.base_resp?.status_code || !body.data.audio.startsWith('https://'))
      throw Error('Missing audio URL');
    return { body: { url: body.data.audio } };
  }
  if (!body.data?.[0]?.url) throw Error('Missing image');
  return { body };
};

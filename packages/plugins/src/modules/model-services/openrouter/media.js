function image({ mediaType, media_type, data }) {
  const mime = mediaType ?? media_type;
  if (!mime?.startsWith('image/') || !data) throw Error('Expected inline image');
  return { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + data } };
}

globalThis.request = function ({ model, body, protocol }) {
  if (protocol === 'multimodal.embeddings') {
    if (body.task) throw Error('Task selection unavailable');
    const input = body.input.map((item) => ({
      content: (item.type === 'multimodal' ? item.content : [item]).map((part) => {
        if (part.type === 'text') return { type: 'text', text: part.text };
        if (part.type === 'image') return image(part.source);
        throw Error('Expected text or image');
      })
    }));
    return { ...body, model, input };
  }
  if (protocol === 'video.generations') {
    if (body.returnLastFrame) throw Error('Last frame export unavailable');
    const frames = [];
    if (body.image) frames.push({ ...image(body.image), frame_type: 'first_frame' });
    if (body.lastFrame) frames.push({ ...image(body.lastFrame), frame_type: 'last_frame' });
    return {
      model,
      prompt: body.prompt,
      duration: body.seconds,
      size: body.size,
      ...(frames.length && { frame_images: frames })
    };
  }
  if (body.mask) throw Error('Masking is unsupported');
  const request = { model, prompt: body.prompt };
  if (protocol === 'openai.images.edits')
    request.input_references = [body.image ?? body['image[]']].flat().map(image);
  for (const field of [
    'size',
    'aspect_ratio',
    'resolution',
    'output_format',
    'response_format',
    'quality',
    'background'
  ])
    if (body[field] !== undefined) request[field] = body[field];
  if (body.n !== undefined) request.n = Number(body.n);
  return request;
};

globalThis.response = function ({ protocol, body }) {
  if (protocol !== 'video.generations') return { body };
  const status =
    { pending: 'queued', in_progress: 'running', expired: 'failed' }[body.status] ?? body.status;
  return { body: { id: body.id, status } };
};

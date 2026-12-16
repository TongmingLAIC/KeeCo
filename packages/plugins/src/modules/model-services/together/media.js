globalThis.request = function ({ model, protocol, body }) {
  const { size, prompt } = body;
  const options = { model, prompt };
  if (size) {
    if (!/^\d{3,4}x\d{3,4}$/.test(size)) throw Error('Expected width x height');
    [options.width, options.height] = size.split('x').map(Number);
  }
  if (protocol === 'video.generations') {
    if (body.returnLastFrame) throw Error('Last frame export unavailable');
    const frames = [];
    if (body.image) frames.push({ frame: 'first', input_image: body.image.data });
    if (body.lastFrame) frames.push({ frame: 'last', input_image: body.lastFrame.data });
    return {
      ...options,
      seconds: String(body.seconds),
      ...(frames.length && { media: { frame_images: frames } })
    };
  }
  if (protocol === 'openai.images.edits') {
    if (body.mask) throw Error('Masking is unsupported');
    const images = [body.image ?? body['image[]']].flat().map((file) => {
      if (!file?.mediaType?.startsWith('image/') || !file.data) throw Error('Expected image');
      return 'data:' + file.mediaType + ';base64,' + file.data;
    });
    if (model.toLowerCase().includes('kontext')) {
      if (images.length !== 1) throw Error('Kontext requires one image');
      options.image_url = images[0];
    } else options.reference_images = images;
  }
  for (const field of [
    'n',
    'width',
    'height',
    'steps',
    'seed',
    'negative_prompt',
    'guidance_scale',
    'response_format',
    'output_format'
  ])
    if (body[field] !== undefined)
      options[field] = ['response_format', 'output_format', 'negative_prompt'].includes(field)
        ? body[field]
        : Number(body[field]);
  return options;
};

globalThis.response = function ({ protocol, body }) {
  if (protocol !== 'video.generations') return { body };
  const status =
    {
      pending: 'queued',
      in_progress: 'running',
      processing: 'running',
      canceled: 'cancelled',
      expired: 'failed'
    }[body.status] ?? body.status;
  return {
    body: {
      id: body.id,
      status,
      ...(status === 'completed' && {
        url: body.outputs.video_url,
        ...(body.seconds && { usage: { video_seconds: body.seconds } })
      })
    }
  };
};

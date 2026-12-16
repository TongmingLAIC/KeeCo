globalThis.request = function ({ protocol, body, model }) {
  if (protocol === 'model.extension') return { ...body, model };
  const sizes = {
    '1280x720': ['16:9', '720p'],
    '720x1280': ['9:16', '720p'],
    '854x480': ['16:9', '480p'],
    '480x854': ['9:16', '480p'],
    '720x720': ['1:1', '720p'],
    '480x480': ['1:1', '480p']
  };
  if (!sizes[body.size] || body.seconds > 15 || body.returnLastFrame) throw Error();
  const [aspect_ratio, resolution] = sizes[body.size];
  const frame = (image) => ({ url: 'data:' + image.media_type + ';base64,' + image.data });
  return {
    model,
    prompt: body.prompt,
    duration: body.seconds,
    aspect_ratio,
    resolution,
    ...(body.image && { image: frame(body.image) }),
    ...(body.lastFrame && { last_frame: frame(body.lastFrame) })
  };
};
globalThis.poll = function ({ pending }) {
  return pending;
};
globalThis.response = function ({ protocol, body, taskId, pending }) {
  const id = taskId ?? pending?.id ?? body.request_id;
  if (!id || (body.request_id && id !== body.request_id)) throw Error();
  const status = body.error
    ? 'failed'
    : body.status === 'done'
      ? 'succeeded'
      : ['expired', 'failed'].includes(body.status)
        ? 'failed'
        : body.status === 'pending' || body.request_id
          ? 'running'
          : null;
  if (!status) throw Error();
  if (protocol === 'model.extension') {
    if (status === 'running') return { pending: { id } };
    if (status === 'failed' || !body.video?.url?.startsWith('https://')) throw Error();
    return { body };
  }
  const video = body.video;
  return {
    body: {
      id,
      status,
      ...(status === 'succeeded' && {
        url: video.url,
        ...(video.duration && { usage: { video_seconds: video.duration } })
      })
    }
  };
};

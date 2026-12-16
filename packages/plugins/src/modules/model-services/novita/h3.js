function reference(file, kind, role) {
  const mime = file.media_type ?? file.mediaType;
  if (!mime.startsWith(kind + '/') || (kind === 'video' && mime !== 'video/mp4'))
    throw Error('Invalid media type');
  const type = kind + '_url';
  return { type, role, [type]: { url: 'data:' + mime + ';base64,' + file.data } };
}
globalThis.request = function ({ model, operation, body }) {
  if (
    !['MiniMax-H3', 'MiniMax-H3-Max'].includes(model) ||
    body.returnLastFrame ||
    body.prompt.length > 7000
  )
    throw Error('Invalid MiniMax H3 request');
  const content = [{ type: 'text', text: body.prompt }];
  if (operation === 'model.novita.regenerate') {
    if (model !== 'MiniMax-H3') throw Error('MiniMax-H3 required');
    content.unshift(reference(body.file, 'video', 'base_video'));
    return { model, content, resolution: '2K' };
  }
  if (operation === 'model.novita.rewrite') {
    if (model !== 'MiniMax-H3') throw Error('MiniMax-H3 required');
    if (body.image) content.push(reference(body.image, 'image', 'reference_image'));
    return { model, content, ...(body.duration && { duration: body.duration }) };
  }
  const duration = body.seconds ?? body.duration;
  if (duration < (model === 'MiniMax-H3' ? 4 : 5) || duration > 15) throw Error('Invalid duration');
  if (operation === 'model.novita.reference') {
    if (body.image) content.push(reference(body.image, 'image', 'reference_image'));
    if (body.reference_audio)
      content.push(reference(body.reference_audio, 'audio', 'reference_audio'));
    if (body.file) content.push(reference(body.file, 'video', 'reference_video'));
    if (content.length === 1) throw Error('Missing reference');
    if (
      (body.resolution === '480P' && model !== 'MiniMax-H3-Max') ||
      (body.resolution === '2K' && model !== 'MiniMax-H3')
    )
      throw Error('Unsupported H3 resolution');
    return {
      model,
      content,
      duration,
      resolution: body.resolution ?? '768P',
      ratio: body.ratio ?? 'adaptive'
    };
  }
  if (body.image) content.push(reference(body.image, 'image', 'first_frame'));
  if (body.lastFrame) content.push(reference(body.lastFrame, 'image', 'last_frame'));
  const [w, h] = body.size.split('x').map(Number);
  const ratio = body.image
    ? 'adaptive'
    : ['1:1', '3:4', '4:3', '9:16', '16:9', '21:9'].find((value) => {
        const [x, y] = value.split(':').map(Number);
        return Math.abs(w / h - x / y) < 0.005;
      });
  if (!ratio) throw Error('Unsupported H3 video ratio');
  const resolution =
    model === 'MiniMax-H3' && Math.min(w, h) >= 1440
      ? '2K'
      : model === 'MiniMax-H3-Max' && Math.min(w, h) <= 480
        ? '480P'
        : '768P';
  return { model, content, duration, resolution, ratio };
};

globalThis.response = function ({ protocol, operation, body, pending }) {
  if (protocol === 'video.generations') {
    if (operation === 'create') return { body: { id: body.task_id, status: 'queued' } };
    const { id, status, content, usage } = body.task;
    return {
      body: {
        id,
        status,
        ...(content?.url && { url: content.url }),
        ...(usage?.total_seconds != null && { usage: { video_seconds: usage.total_seconds } })
      }
    };
  }
  if (!pending) return { pending: { id: body.task_id } };
  const task = body.task;
  if (task.id !== pending.id) throw Error('Task mismatch');
  if (['queued', 'running'].includes(task.status)) return { pending };
  if (task.status !== 'succeeded') throw Error('H3 task failed');
  if (operation === 'model.novita.rewrite')
    return { body: { prompt: task.content.prompt }, ...(task.usage && { usage: task.usage }) };
  if (!task.content.url.startsWith('https://')) throw Error('Invalid video URL');
  return { body: { url: task.content.url } };
};
globalThis.poll = function ({ pending }) {
  return { id: pending.id };
};

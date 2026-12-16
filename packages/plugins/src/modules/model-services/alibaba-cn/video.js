globalThis.request = function ({ model, body }) {
  const { image, lastFrame, prompt, seconds, size } = body;
  const wan3 = model.startsWith('wan3.0-video');
  const mediaInput = wan3 || model.startsWith('wan2.7-i2v');
  const ratios = {
    ...(wan3 && {
      '854x480': '16:9',
      '480x854': '9:16',
      '640x480': '4:3',
      '480x640': '3:4',
      '480x480': '1:1'
    }),
    '1280x720': '16:9',
    '720x1280': '9:16',
    '960x960': '1:1',
    '1104x832': '4:3',
    '832x1104': '3:4',
    '1920x1080': '16:9',
    '1080x1920': '9:16',
    '1440x1440': '1:1',
    '1648x1248': '4:3',
    '1248x1648': '3:4'
  };
  if (
    body.returnLastFrame ||
    (lastFrame && !mediaInput) ||
    !ratios[size] ||
    seconds < 2 ||
    seconds > (wan3 ? 30 : 15)
  )
    throw Error('Invalid Wan parameters');
  const resolution =
    size.includes('x480') || size.startsWith('480x')
      ? '480P'
      : ['1280x720', '720x1280', '960x960', '1104x832', '832x1104'].includes(size)
        ? '720P'
        : '1080P';
  const inline = (frame) => 'data:' + frame.media_type + ';base64,' + frame.data;
  const input = { prompt };
  if (image) {
    if (mediaInput) {
      input.media = [{ type: 'first_frame', url: inline(image) }];
      if (lastFrame) input.media.push({ type: 'last_frame', url: inline(lastFrame) });
    } else input.img_url = inline(image);
  }
  return {
    model,
    input,
    parameters: { resolution, duration: seconds, ...(!image && { ratio: ratios[size] }) }
  };
};
globalThis.response = function ({ body }) {
  const states = {
    PENDING: 'queued',
    RUNNING: 'running',
    SUCCEEDED: 'succeeded',
    FAILED: 'failed',
    CANCELED: 'cancelled'
  };
  const { task_id, task_status, video_url } = body.output;
  return {
    body: {
      id: task_id,
      status: states[task_status],
      ...(video_url && { url: video_url }),
      ...(body.usage?.duration != null && { usage: { video_seconds: body.usage.duration } })
    }
  };
};

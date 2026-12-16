function inline(image) {
  return 'data:' + image.media_type + ';base64,' + image.data;
}
globalThis.request = function ({ model, body }) {
  const { image, lastFrame, prompt, seconds, size } = body;
  if (body.returnLastFrame) throw Error('Last frame output unavailable');
  const ratios = {
    '1366x768': '16:9',
    '768x1366': '9:16',
    '768x768': '1:1',
    '1024x768': '4:3',
    '768x1024': '3:4',
    '2720x1536': '16:9',
    '1536x2720': '9:16',
    '2048x2048': '1:1',
    '854x480': '16:9',
    '480x854': '9:16'
  };
  if (
    !model.startsWith('MiniMax-H3') ||
    !ratios[size] ||
    seconds < (model === 'MiniMax-H3-Max' ? 5 : 4) ||
    seconds > 15
  )
    throw Error('Invalid H3 parameters');
  const resolution = size.includes('480') ? '480P' : size.includes('768') ? '768P' : '2K';
  if (
    (model === 'MiniMax-H3' && resolution === '480P') ||
    (model !== 'MiniMax-H3' && resolution === '2K')
  )
    throw Error('Unsupported H3 resolution');
  const content = [{ type: 'text', text: prompt }];
  if (image)
    content.push({ type: 'image_url', role: 'first_frame', image_url: { url: inline(image) } });
  if (lastFrame)
    content.push({ type: 'image_url', role: 'last_frame', image_url: { url: inline(lastFrame) } });
  return { model, content, duration: seconds, resolution, ...(!image && { ratio: ratios[size] }) };
};

globalThis.response = function ({ operation, body }) {
  if (body.base_resp && body.base_resp.status_code !== 0) throw Error('MiniMax task failed');
  if (operation === 'create') return { body: { id: body.task_id, status: 'queued' } };
  const { id, status, content, duration } = body;
  return {
    body: {
      id,
      status,
      ...(status === 'succeeded' && {
        url: content.url,
        ...(duration != null && { usage: { video_seconds: duration } })
      })
    }
  };
};

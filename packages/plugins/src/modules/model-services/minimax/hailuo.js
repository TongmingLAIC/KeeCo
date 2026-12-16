function inline(image) {
  return 'data:' + image.media_type + ';base64,' + image.data;
}
globalThis.request = function ({ model, body }) {
  const { image, lastFrame, prompt, seconds, size } = body;
  if (body.returnLastFrame) throw Error('Last frame output unavailable');
  const resolution = {
    '1366x768': '768P',
    '768x1366': '768P',
    '1920x1080': '1080P',
    '1080x1920': '1080P'
  }[size];
  if (
    !model.startsWith('MiniMax-Hailuo-') ||
    lastFrame ||
    !resolution ||
    ![6, 10].includes(seconds) ||
    (resolution === '1080P' && seconds !== 6)
  )
    throw Error('Invalid Hailuo parameters');
  return {
    model,
    prompt,
    duration: seconds,
    resolution,
    ...(image && { first_frame_image: inline(image) })
  };
};
globalThis.response = function ({ operation, body }) {
  if (body.base_resp && body.base_resp.status_code !== 0) throw Error('MiniMax task failed');
  if (operation === 'create') return { body: { id: body.task_id, status: 'queued' } };
  if (operation === 'file') return { body: { url: body.file.download_url } };
  const states = {
    Preparing: 'queued',
    Queueing: 'queued',
    Processing: 'running',
    Success: 'succeeded',
    Fail: 'failed'
  };
  return {
    body: {
      id: body.task_id,
      status: states[body.status],
      ...(body.file_id && { file_id: body.file_id })
    }
  };
};

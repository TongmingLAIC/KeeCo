globalThis.request = function ({ model, body }) {
  const { prompt, size, image, lastFrame, seconds } = body;
  if (
    body.returnLastFrame ||
    prompt.length > 512 ||
    ![5, 10].includes(seconds) ||
    ![
      '1280x720',
      '720x1280',
      '1024x1024',
      '1920x1080',
      '1080x1920',
      '2048x1080',
      '3840x2160'
    ].includes(size)
  )
    throw Error('Invalid CogVideoX parameters');
  const frame = (input) => {
    if (!['image/png', 'image/jpeg'].includes(input.media_type)) throw Error('Invalid frame');
    return 'data:' + input.media_type + ';base64,' + input.data;
  };
  return {
    model,
    prompt,
    size,
    duration: seconds,
    ...(image && { image_url: lastFrame ? [frame(image), frame(lastFrame)] : frame(image) })
  };
};
globalThis.response = function ({ body }) {
  const states = { PROCESSING: 'running', SUCCESS: 'succeeded', FAIL: 'failed' };
  const url = body.video_result?.[0]?.url;
  return {
    body: {
      id: body.id,
      status: states[body.task_status],
      ...(url && { url }),
      ...(body.usage && { usage: body.usage })
    }
  };
};

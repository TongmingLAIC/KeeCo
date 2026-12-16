globalThis.request = function ({ model, body }) {
  const { image, lastFrame, prompt, seconds, size } = body;
  const ratios = {
    '1280x720': '16:9',
    '720x1280': '9:16',
    '720x720': '1:1',
    '1920x1080': '16:9',
    '1080x1920': '9:16',
    '1080x1080': '1:1'
  };
  if (body.returnLastFrame || !ratios[size] || seconds < 3 || seconds > 15)
    throw Error('Invalid Qianfan video parameters');
  const frames = image
    ? { image: image.data, ...(lastFrame && { image_tail: lastFrame.data }) }
    : { aspect_ratio: ratios[size] };
  return {
    model,
    type: image ? 'img2video' : 'text2video',
    model_parameters: {
      prompt,
      ...frames,
      mode: size.includes('1080') ? 'pro' : 'std',
      duration: String(seconds)
    }
  };
};
globalThis.response = function ({ body }) {
  if (body.code !== 0) throw Error('Video task failed');
  const states = {
    submitted: 'queued',
    processing: 'running',
    succeed: 'succeeded',
    failed: 'failed'
  };
  const { task_id, task_status, task_result } = body.data;
  const video = task_result?.videos?.[0];
  const seconds = body.usage?.duration ?? video?.duration;
  return {
    body: {
      id: task_id,
      status: states[task_status],
      ...(video && { url: video.url }),
      ...(seconds != null && { usage: { video_seconds: seconds } })
    }
  };
};

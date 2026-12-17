globalThis.request = function ({ model, body }) {
  const { image, prompt, seconds, size } = body;
  const ratios = {
    '1280x720': '16:9',
    '720x1280': '9:16',
    '720x720': '1:1',
    '960x720': '4:3',
    '720x960': '3:4'
  };
  if (
    body.returnLastFrame ||
    body.lastFrame ||
    !ratios[size] ||
    seconds !== 5 ||
    (image && !['image/png', 'image/jpeg'].includes(image.media_type))
  )
    throw Error('Invalid Hunyuan video parameters');
  const input = image
    ? { image: 'data:' + image.media_type + ';base64,' + image.data }
    : { aspect_ratio: ratios[size] };
  return { model, prompt, duration: seconds, resolution: '720p', ...input };
};
globalThis.response = function ({ operation, body }) {
  const url = body.videos?.[0]?.url;
  return {
    body: {
      id: body.task_id,
      status: operation === 'create' && !body.status ? 'queued' : body.status,
      ...(url && { url })
    }
  };
};

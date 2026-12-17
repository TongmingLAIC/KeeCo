globalThis.request = function ({ model, body, protocol }) {
  const { size, n, image, ['image[]']: files, ...params } = body;
  const ratio = {
    '1024x1024': '1:1',
    '1536x1024': '3:2',
    '1024x1536': '2:3',
    '1280x720': '16:9',
    '720x1280': '9:16'
  }[size];
  if (!params.prompt || params.mask || (size && size !== 'auto' && !ratio)) throw Error();
  if (protocol === 'openai.images.edits') {
    const images = [].concat(image || files).map((file) => {
      if (!file?.data || !file.mediaType.startsWith('image/')) throw Error();
      return { type: 'image_url', url: 'data:' + file.mediaType + ';base64,' + file.data };
    });
    if (images.length === 1) params.image = images[0];
    else params.images = images;
  }
  return { ...params, model, ...(ratio && { aspect_ratio: ratio }), ...(n && { n: Number(n) }) };
};
globalThis.poll = function ({ pending }) {
  return pending;
};
globalThis.response = function ({ body, status, pending }) {
  if (body.error) throw Error();
  if (Array.isArray(body.data) && body.data.length) return { body };
  if (status === 202 || body.request_id) return { pending: { id: pending?.id ?? body.request_id } };
  throw Error();
};

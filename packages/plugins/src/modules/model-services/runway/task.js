globalThis.request = function ({ protocol, model, body }) {
  if (protocol === 'model.extension') return { ...body, model };
  const { prompt, size, image, ['image[]']: images, n, response_format, ...options } = body;
  if (
    !prompt ||
    (n && Number(n) !== 1) ||
    (response_format && response_format !== 'url') ||
    options.mask
  )
    throw Error();
  const params = { ...options, model, promptText: prompt };
  if (size && size !== 'auto') params.ratio = size.replace('x', ':');
  if (protocol === 'openai.images.edits') {
    params.referenceImages = [].concat(image || images).map((file) => {
      if (!file?.data || !file.mediaType.startsWith('image/')) throw Error();
      return { uri: 'data:' + file.mediaType + ';base64,' + file.data };
    });
  }
  return params;
};

globalThis.poll = function ({ pending }) {
  return pending;
};
globalThis.response = function ({ protocol, body, attempt }) {
  if (!body.id) throw Error();
  if ((!attempt && !body.status) || ['PENDING', 'THROTTLED', 'RUNNING'].includes(body.status))
    return { pending: { id: body.id } };
  if (
    body.status !== 'SUCCEEDED' ||
    !Array.isArray(body.output) ||
    !body.output.length ||
    body.output.some((url) => typeof url !== 'string' || !url.startsWith('https://'))
  )
    throw Error();
  return {
    body: protocol === 'model.extension' ? body : { data: body.output.map((url) => ({ url })) }
  };
};

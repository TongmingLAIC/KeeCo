globalThis.request = function ({ model, body, protocol }) {
  const { image, mask, prompt, size, n, response_format } = body;
  const variation = protocol === 'openai.images.variations';
  if (variation && (model !== 'ernie-irag-edit' || !prompt || mask))
    throw Error('Expected ERNIE image variation with prompt');
  const inline = (file) => {
    if (!file.mediaType?.startsWith('image/') || !file.data) throw Error('Expected one image');
    return 'data:' + file.mediaType + ';base64,' + file.data;
  };
  const images = [image ?? body['image[]']].flat().map(inline);
  if (images.length > 1 && (model !== 'qwen-image-edit' || images.length > 3))
    throw Error('Invalid reference image count');
  return {
    model,
    ...(prompt && { prompt }),
    image: images.length === 1 ? images[0] : images,
    ...(variation && { feature: 'variation' }),
    ...(!variation &&
      mask &&
      model === 'ernie-irag-edit' && { feature: prompt ? 'repaint' : 'erase' }),
    ...(mask && { mask: inline(mask) }),
    ...(n && { n: Number(n) }),
    ...(size && { size }),
    ...(response_format && { response_format })
  };
};
globalThis.response = function ({ body }) {
  if (!body.data?.length) throw Error('Missing image');
  return { body };
};

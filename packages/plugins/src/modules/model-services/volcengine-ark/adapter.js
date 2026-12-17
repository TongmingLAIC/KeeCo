globalThis.request = function ({ model, protocol, operation, body }) {
  if (protocol === 'openai.images.edits') {
    const { image, prompt, mask, n, size, response_format } = body;
    if (mask || (n != null && Number(n) !== 1)) throw Error('Unsupported Seedream parameters');
    const images = [image ?? body['image[]']].flat().map((file) => {
      if (!file.mediaType?.startsWith('image/') || !file.data) throw Error('Invalid image');
      return 'data:' + file.mediaType + ';base64,' + file.data;
    });
    return {
      model,
      prompt,
      image: images.length === 1 ? images[0] : images,
      ...(size && { size }),
      ...(response_format && { response_format })
    };
  }
  if (operation === 'model.ark.tokenize') return { model, text: [body.text] };
  if (!/^https:\/\/[^\s/@]+\/\S+$/.test(body.image_url)) throw Error('Invalid image URL');
  return { model, content: [{ type: 'image_url', image_url: { url: body.image_url } }] };
};
globalThis.poll = function ({ pending }) {
  return { id: pending.id };
};
globalThis.response = function ({ protocol, operation, body, pending }) {
  if (protocol === 'openai.images.edits') {
    if (!body.data?.length) throw Error('Missing image');
    return { body };
  }
  if (operation === 'model.ark.tokenize') {
    const { total_tokens, token_ids } = body.data[0];
    return { body: { total_tokens, token_ids } };
  }
  if (!body.id || (pending && pending.id !== body.id)) throw Error('Task mismatch');
  if ((!pending && !body.status) || ['queued', 'running'].includes(body.status))
    return { pending: { id: body.id } };
  if (body.status !== 'succeeded') throw Error('Seed3D generation failed');
  return { body: { file_url: body.content.file_url } };
};

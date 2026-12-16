globalThis.request = function ({ model, operation, body }) {
  if (operation === 'model.kimi.estimate') return { model, messages: body.messages };
  if (operation === 'model.kimi.upload') {
    const purpose = body.file.mediaType.split('/')[0];
    if (!['image', 'video'].includes(purpose)) throw Error('Expected an image or a video');
    return { purpose, file: { name: 'asset.' + body.file.mediaType.split('/')[1], ...body.file } };
  }
  if (operation === 'model.kimi.fetch' && !/^https?:\/\//i.test(body.url))
    throw Error('Expected a web address');
  return body;
};
globalThis.response = function ({ operation, body }) {
  if (operation === 'model.kimi.upload') {
    if (!/^[a-zA-Z0-9_-]+$/.test(body.id)) throw Error('Invalid asset');
    return { body: { id: body.id, url: 'ms://' + body.id } };
  }
  if (operation === 'model.kimi.estimate') return { body: { tokens: body.data.total_tokens } };
  if (operation === 'model.kimi.fetch')
    return { body: { url: body.url, title: body.title, markdown: body.markdown } };
  return {
    body: {
      results: body.search_results.map(({ title, url, snippet, text, date }) => ({
        title,
        url,
        ...(snippet && { snippet }),
        ...(text && { text }),
        ...(date && { date })
      }))
    }
  };
};

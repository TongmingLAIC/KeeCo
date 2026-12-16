globalThis.request = function ({ model, body, operation }) {
  if (operation === 'model.glm.search')
    return {
      search_engine: model,
      search_query: body.query,
      ...(body.count && { count: body.count })
    };
  if (operation === 'model.glm.ocr')
    return { model, file: 'data:' + body.file.mediaType + ';base64,' + body.file.data };
  return { model, messages: [{ role: 'user', content: body.text }] };
};
globalThis.response = function ({ body, operation }) {
  if (operation === 'model.glm.search')
    return {
      body: {
        results: body.search_result.map(({ title, link, content }) => ({
          title,
          link,
          content: content ?? ''
        }))
      }
    };
  if (operation === 'model.glm.ocr') return { body: { markdown: body.md_results } };
  return { body: { total_tokens: body.usage.total_tokens } };
};

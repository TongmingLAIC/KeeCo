globalThis.request = function ({ model, operation, body }) {
  if (operation === 'model.code.fim') return { ...body, model, stream: false };
  if (operation === 'model.document.ocr') {
    if (!/^https:\/\/|^data:(?:application\/pdf|image\/[a-z0-9.+-]+);base64,/.test(body.url))
      throw Error('Expected HTTPS or inline PDF/image');
    const type = body.kind + '_url';
    return {
      model,
      document: { type, [type]: body.url },
      include_image_base64: false,
      ...(body.pages && { pages: body.pages })
    };
  }
  const input =
    operation === 'model.chat.classify'
      ? { messages: body.messages }
      : (body.messages ?? body.text);
  return { model, input };
};
globalThis.response = function ({ operation, body }) {
  if (operation === 'model.code.fim')
    return {
      body: { text: body.choices[0].message.content },
      ...(body.usage && { usage: body.usage })
    };
  if (operation === 'model.document.ocr')
    return { body: { pages: body.pages.map(({ index, markdown }) => ({ index, markdown })) } };
  const result = body.results[0];
  if (operation.endsWith('.classify')) return { body: { scores: result.map((row) => row.scores) } };
  return {
    body: {
      categories: Object.keys(result.categories).map((name) => ({
        name,
        flagged: result.categories[name],
        score: result.category_scores[name]
      }))
    }
  };
};

globalThis.request = function ({ model, operation, body }) {
  if (operation === 'model.text.segment') {
    if (
      !['cl100k_base', 'o200k_base', 'p50k_base', 'r50k_base', 'p50k_edit', 'gpt2'].includes(model)
    )
      throw Error('Unsupported tokenizer');
    return { ...body, tokenizer: model, return_chunks: true };
  }
  if (!body.input.every((item) => Boolean(item.text) !== Boolean(item.image)))
    throw Error('Expected one input per item');
  return { ...body, model };
};

globalThis.response = function ({ operation, body }) {
  if (operation === 'model.text.segment')
    return { body: { chunks: body.chunks, num_tokens: body.num_tokens } };
  return {
    body: {
      predictions: body.data.map(({ index, prediction, score }) => ({ index, prediction, score }))
    }
  };
};

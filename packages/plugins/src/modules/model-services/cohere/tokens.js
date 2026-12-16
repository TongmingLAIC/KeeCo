globalThis.request = function ({ model, body }) {
  return { ...body, model };
};
globalThis.response = function ({ operation, body }) {
  return {
    body: operation === 'model.text.tokenize' ? { tokens: body.tokens } : { text: body.text }
  };
};

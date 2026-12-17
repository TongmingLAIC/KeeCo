globalThis.request = function ({ model, body }) {
  if (typeof body.input !== 'string' && !Array.isArray(body.input)) throw Error();
  return { ...body, model };
};
globalThis.response = function ({ body }) {
  return { body };
};

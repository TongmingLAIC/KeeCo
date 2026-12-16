globalThis.request = function ({ model, body }) {
  return { ...body, model, stream: false };
};
globalThis.response = function ({ body }) {
  return { body: { text: body.choices[0].text }, ...(body.usage && { usage: body.usage }) };
};

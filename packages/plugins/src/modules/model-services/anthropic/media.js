globalThis.request = function ({ model, operation, body }) {
  const pdf = operation === 'model.document.analyze';
  if (!pdf && !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(body.mediaType))
    throw Error();
  const source = {
    type: 'base64',
    media_type: pdf ? 'application/pdf' : body.mediaType,
    data: body.data
  };
  return {
    model,
    max_tokens: body.max_tokens ?? 4096,
    messages: [
      {
        role: 'user',
        content: [
          { type: pdf ? 'document' : 'image', source },
          { type: 'text', text: body.prompt }
        ]
      }
    ]
  };
};
globalThis.response = function ({ body }) {
  return {
    body,
    ...(body.usage && {
      usage: { prompt_tokens: body.usage.input_tokens, completion_tokens: body.usage.output_tokens }
    })
  };
};

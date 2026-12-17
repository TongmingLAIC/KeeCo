globalThis.request = function ({ body, model }) {
  if (!['flux.1-dev', 'flux.1-schnell'].includes(model))
    throw Error('Expected flux.1-dev or flux.1-schnell');
  if ((body.size && body.size !== '1024x1024') || (body.n && Number(body.n) !== 1))
    throw Error('Expected one 1024x1024 image');
  return {
    prompt: body.prompt,
    width: 1024,
    height: 1024,
    ...(body.seed !== undefined && { seed: body.seed }),
    ...(body.steps && { steps: body.steps })
  };
};
globalThis.response = function ({ body }) {
  return {
    body: {
      data: body.artifacts.map((item) => {
        if (item.finishReason !== 'SUCCESS' || !item.base64) throw Error('Image unavailable');
        return { b64_json: item.base64 };
      })
    }
  };
};

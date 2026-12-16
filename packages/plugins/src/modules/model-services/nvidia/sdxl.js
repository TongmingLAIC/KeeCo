globalThis.request = function ({ body, model }) {
  if (
    model !== 'stable-diffusion-xl' ||
    (body.size && body.size !== '1024x1024') ||
    (body.n && Number(body.n) !== 1)
  )
    throw Error('Expected one 1024x1024 SDXL image');
  const text_prompts = [{ text: body.prompt, weight: 1 }];
  if (body.negative_prompt) text_prompts.push({ text: body.negative_prompt, weight: -1 });
  return {
    text_prompts,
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

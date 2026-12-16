globalThis.directory = function ({ body }) {
  return {
    data: body.models.map(({ name, vision, contextLength }) => ({
      id: name,
      capabilities: { image_input: vision === true },
      ...(contextLength && { context_length: contextLength })
    }))
  };
};

globalThis.request = function ({ model, operation, body, stream }) {
  if (operation === 'model.topic') return { engine: model, text: body.text };
  const { model: _model, ...chat } = body;
  return { ...chat, engine: model, stream };
};

globalThis.response = function ({ model, operation, body }) {
  const usage = body.usage ? { usage: body.usage } : {};
  if (operation === 'model.topic') return { body: { label: body.category }, ...usage };
  return {
    body: {
      model,
      choices: [
        { index: 0, message: { role: 'assistant', content: body.answer }, finish_reason: 'stop' }
      ],
      ...usage
    }
  };
};

globalThis.event = function ({ model, data }) {
  if (data === '[DONE]') return { data };
  const frame = JSON.parse(data);
  return {
    data: {
      model,
      choices: [
        {
          index: 0,
          delta: { content: frame.text ?? '' },
          finish_reason: frame.done ? 'stop' : null
        }
      ],
      ...(frame.usage && { usage: frame.usage })
    }
  };
};

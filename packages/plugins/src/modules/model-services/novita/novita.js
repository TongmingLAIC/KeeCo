globalThis.request = function ({ operation, protocol, model, body }) {
  if (protocol === 'openai.images.edits') {
    const { image, 'image[]': images, mask, ...settings } = body;
    const files = [].concat(image ?? images ?? []);
    if (files.length !== 1 || mask || (image && images))
      throw Error('Expected exactly one layer source');
    return { model, ...settings, 'image[]': files[0] };
  }
  switch (operation) {
    case 'model.novita.completion':
      return { model, ...body, stream: false };
    case 'model.novita.decide': {
      const { image, ...settings } = body;
      if (body.kind === 'choice' && !body.options) throw Error('Expected choices');
      if (image) {
        if (!image.mediaType.startsWith('image/')) throw Error('Expected an image');
        settings.state = [
          body.state ?? '',
          { image: 'data:' + image.mediaType + ';base64,' + image.data }
        ];
      }
      return { model, ...settings };
    }
    case 'model.novita.exa.search':
      return { query: body.query, numResults: body.limit ?? 5, contents: { text: true } };
    case 'model.novita.exa.answer':
      return { query: body.query, text: true };
    case 'model.novita.tavily.search':
      return { query: body.query, max_results: body.limit ?? 5 };
  }
  if ((body.urls ?? [body.url]).some((url) => !/^https?:\/\//i.test(url)))
    throw Error('Expected a web address');
  if (operation === 'model.novita.exa.contents') return { urls: body.urls, text: true };
  if (operation === 'model.novita.tavily.extract') return { urls: body.urls };
  return { url: body.url, limit: body.limit ?? 5 };
};

globalThis.response = function ({ operation, protocol, body }) {
  if (protocol === 'openai.images.edits') {
    if (!body.data?.length) throw Error('Expected image layers');
    return {
      body,
      ...(body.usage && {
        usage: {
          prompt_tokens: body.usage.input_tokens,
          completion_tokens: body.usage.output_tokens
        }
      })
    };
  }
  if (operation === 'model.novita.completion')
    return { body: { text: body.choices[0].text }, ...(body.usage && { usage: body.usage }) };
  if (operation === 'model.novita.decide') {
    const { choice, choice_index, options, probabilities } = body;
    if (options.length !== probabilities.length || options[choice_index] !== choice)
      throw Error('Invalid decision');
    return {
      body: { choice, choice_index, options, probabilities },
      ...(body.usage && { usage: body.usage })
    };
  }
  if (operation === 'model.novita.tavily.map') return { body: { urls: body.results } };
  const page = ({ url, title, text, content, raw_content }) => ({
    url,
    ...(title && { title }),
    content: text ?? content ?? raw_content ?? ''
  });
  if (operation === 'model.novita.exa.answer')
    return { body: { answer: body.answer, citations: body.citations.map(page) } };
  return { body: { results: body.results.map(page) } };
};

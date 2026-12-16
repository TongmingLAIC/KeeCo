function input(item) {
  const parts = item.type === 'multimodal' ? item.content : [item];
  if (
    parts.length > 2 ||
    (parts.length === 2 && (parts[0].type !== 'text' || parts[1].type !== 'image'))
  )
    throw Error('Expected text followed by one image');
  return parts
    .map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type !== 'image' || !['image/jpeg', 'image/png'].includes(part.source.media_type))
        throw Error('Expected PNG or JPEG');
      const url = 'data:' + part.source.media_type + ';base64,' + part.source.data;
      return parts.length === 1 ? url : '<img src="' + url + '">';
    })
    .join('');
}

globalThis.request = function ({ body, model, protocol }) {
  if (protocol === 'cohere.rerank') {
    if (typeof body.query !== 'string' || body.documents.some((item) => typeof item !== 'string'))
      throw Error('Text documents required');
    return {
      model,
      query: { text: body.query },
      passages: body.documents.map((text) => ({ text }))
    };
  }
  const { task, ...request } = body;
  request.model = model;
  if (task && !['retrieval.query', 'retrieval.passage'].includes(task))
    throw Error('Unsupported embedding task');
  if (protocol === 'multimodal.embeddings') request.input = body.input.map(input);
  if (model.startsWith('nvidia/') && model !== 'nvidia/nvclip')
    request.input_type = body.input_type ?? (task === 'retrieval.query' ? 'query' : 'passage');
  return request;
};

globalThis.response = function ({ body, protocol, model }) {
  if (protocol === 'cohere.rerank') {
    return {
      body: {
        results: body.rankings.map(({ index, logit }) => ({ index, relevance_score: logit }))
      }
    };
  }
  return { body: { ...body, model } };
};

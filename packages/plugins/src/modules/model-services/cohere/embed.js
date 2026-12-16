function content(part) {
  if (part.type === 'text') return { type: 'text', text: part.text };
  if (part.type === 'image' && part.source.type === 'base64')
    return {
      type: 'image_url',
      image_url: { url: 'data:' + part.source.media_type + ';base64,' + part.source.data }
    };
  throw Error('Embed requires text or image content');
}

globalThis.request = function ({ model, body, protocol }) {
  if (body.encoding_format && body.encoding_format !== 'float')
    throw Error('Float embeddings required');
  const input_type =
    body.input_type ??
    {
      'retrieval.query': 'search_query',
      'retrieval.passage': 'search_document',
      classification: 'classification',
      clustering: 'clustering',
      semantic_similarity: 'clustering'
    }[body.task] ??
    'search_document';
  const options = { model, input_type, embedding_types: ['float'] };
  if (body.dimensions) options.output_dimension = body.dimensions;
  if (protocol === 'multimodal.embeddings')
    options.inputs = body.input.map((item) => ({
      content: (item.type === 'multimodal' ? item.content : [item]).map(content)
    }));
  else options.texts = [body.input].flat();
  return options;
};

globalThis.response = function ({ model, body }) {
  const tokens = body.meta?.billed_units?.input_tokens;
  return {
    body: {
      model,
      object: 'list',
      data: body.embeddings.float.map((embedding, index) => ({
        embedding,
        index,
        object: 'embedding'
      })),
      ...(Number.isInteger(tokens) && { usage: { prompt_tokens: tokens, total_tokens: tokens } })
    }
  };
};

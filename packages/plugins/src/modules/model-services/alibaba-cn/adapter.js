function inline(file) {
  const type = file.media_type ?? file.mediaType;
  if (!type || !file.data) throw Error('Missing media');
  return 'data:' + type + ';base64,' + file.data;
}
function embeddingPart(part) {
  if (part.type === 'text') return { text: part.text };
  if (!['image', 'video'].includes(part.type) || part.source.type !== 'base64')
    throw Error('Unsupported input');
  return { [part.type]: inline(part.source) };
}
globalThis.request = function ({ model, body, protocol }) {
  switch (protocol) {
    case 'openai.audio.transcriptions': {
      const messages = body.prompt ? [{ role: 'system', content: body.prompt }] : [];
      messages.push({
        role: 'user',
        content: [{ type: 'input_audio', input_audio: { data: inline(body.file) } }]
      });
      return {
        model,
        messages,
        stream: false,
        ...(body.language && { asr_options: { language: body.language } })
      };
    }
    case 'cohere.rerank': {
      const { query, documents, top_n, return_documents } = body;
      const input = model.startsWith('qwen3-vl-rerank')
        ? { query: { text: query }, documents: documents.map((text) => ({ text })) }
        : { query, documents };
      return {
        model,
        input,
        parameters: {
          ...(top_n != null && { top_n }),
          ...(return_documents != null && { return_documents })
        }
      };
    }
    case 'multimodal.embeddings': {
      if (body.task || body.encoding_format === 'base64')
        throw Error('Unsupported embedding option');
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const fusion = inputs.length === 1 && inputs[0].type === 'multimodal';
      const contents = (fusion ? inputs[0].content : inputs).map(embeddingPart);
      return {
        model,
        input: { contents },
        parameters: {
          ...(fusion && { enable_fusion: true }),
          ...(body.dimensions && { dimension: body.dimensions })
        }
      };
    }
    case 'model.extension':
      return { model, input: body };
    default: {
      const { prompt, size, image, mask, n, response_format } = body;
      if (mask) throw Error('Unsupported mask');
      const content =
        protocol === 'openai.images.edits'
          ? [image ?? body['image[]']].flat().map((file) => ({ image: inline(file) }))
          : [];
      content.push({ text: prompt });
      return {
        model,
        input: { messages: [{ role: 'user', content }] },
        parameters: {
          ...(size && size !== 'auto' && { size: size.replace('x', '*') }),
          ...(n && { n: Number(n) }),
          ...(response_format && { response_format })
        }
      };
    }
  }
};
globalThis.response = function ({ protocol, body, model }) {
  if (body.code || body.error) throw Error('DashScope request failed');
  switch (protocol) {
    case 'openai.audio.transcriptions':
      return {
        body: { text: body.choices[0].message.content },
        ...(body.usage && { usage: body.usage })
      };
    case 'cohere.rerank':
      return { body: { results: body.output.results } };
    case 'multimodal.embeddings':
      return {
        body: {
          model,
          object: 'list',
          data: body.output.embeddings.map(({ embedding, index }, i) => ({
            object: 'embedding',
            index: index ?? i,
            embedding
          }))
        }
      };
    case 'model.extension':
      return { body: { url: body.output.audio.url } };
    default: {
      const data = body.output.choices
        .flatMap((item) => item.message.content)
        .filter((item) => item.image)
        .map(({ image }) =>
          image.startsWith('data:image/') ? { b64_json: image.split(',')[1] } : { url: image }
        );
      if (!data.length) throw Error('Missing image');
      return { body: { data } };
    }
  }
};

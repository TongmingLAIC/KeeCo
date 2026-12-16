globalThis.request = function ({ model, body, stream }) {
  const { stream_options: _options, ...request } = body;
  request.messages = body.messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'file') return part;
        if (!part.file.file_data) throw Error('Inline file required');
        return { type: 'document_url', document_url: part.file.file_data };
      })
    };
  });
  return { ...request, model, stream };
};
globalThis.response = ({ body }) => ({ body });
globalThis.event = ({ data }) => ({ data: data === '[DONE]' ? data : JSON.parse(data) });

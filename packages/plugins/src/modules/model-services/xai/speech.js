globalThis.request = function ({ protocol, body }) {
  if (protocol === 'openai.audio.transcriptions') {
    const { file, model, response_format, ...params } = body;
    if (!file?.data || (response_format && !['json', 'verbose_json'].includes(response_format)))
      throw Error();
    return { ...params, file };
  }
  const { input, voice, response_format, model, language, ...params } = body;
  if (!input) throw Error();
  return {
    ...params,
    text: input,
    language: language || 'auto',
    ...(voice && { voice_id: voice }),
    ...(response_format && { output_format: { ...params.output_format, codec: response_format } })
  };
};
globalThis.response = function ({ body }) {
  if (typeof body.text !== 'string') throw Error();
  return { body };
};

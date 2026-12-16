globalThis.request = function ({ model, body, protocol, clientId }) {
  const cuid = body.cuid ?? clientId;
  if (typeof cuid !== 'string' || !/^[A-Za-z0-9_-]{1,60}$/.test(cuid))
    throw Error('Expected an anonymous client identifier');
  if (protocol === 'openai.audio.speech') {
    const { input, voice, response_format = 'mp3' } = body;
    if (!/^\d+$/.test(voice) || !['mp3', 'wav'].includes(response_format))
      throw Error('Invalid voice or output format');
    return {
      tex: input,
      cuid,
      per: Number(voice),
      aue: response_format === 'wav' ? 6 : 3,
      lan: 'zh',
      ctp: '1'
    };
  }
  if (/[^a-zA-Z0-9+/=]/.test(body.speech)) throw Error('Expected base64 audio');
  return { model, cuid, rate: 16000, speech: body.speech, enable_detail: 0 };
};
globalThis.response = function ({ body }) {
  if (body.error_code) throw Error('Audio transcription failed');
  return { body: { text: body.result[0] } };
};

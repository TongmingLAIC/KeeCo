globalThis.request = function ({ model, body }) {
  if (body.type === 'open')
    return {
      type: 'json',
      waitForReady: true,
      data: {
        setup: {
          model: 'models/' + model.replace(/^models\//, ''),
          generationConfig: { responseModalities: ['AUDIO'] }
        }
      }
    };
  if (body.type === 'finish')
    return { type: 'json', data: { realtimeInput: { audioStreamEnd: true } } };
  if (body.type === 'binary')
    return {
      type: 'json',
      data: { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: body.data } } }
    };
  if (body.data.setup || body.data.model) throw Error();
  return body;
};
globalThis.response = function ({ body, finishing }) {
  if (body.data.setupComplete) return { type: 'ready' };
  if (finishing && body.data.serverContent?.turnComplete) return { type: 'close' };
  return body;
};

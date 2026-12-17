globalThis.request = function ({ model, body }) {
  if (body.type === 'open')
    return {
      type: 'json',
      waitForReady: true,
      data: {
        type: 'session.start',
        session: { model, audio: { format: { type: 'audio/pcm', rate: 24000 } } }
      }
    };
  if (body.type === 'finish') return { type: 'json', data: { type: 'session.close' } };
  if (body.type === 'binary')
    return { type: 'json', data: { type: 'session.input_audio.append', audio: body.data } };
  if (
    body.data.type === 'session.start' ||
    body.data.session?.model ||
    body.data.session?.delegation ||
    body.data.model
  )
    throw Error();
  return body;
};
globalThis.response = function ({ body }) {
  if (body.data.type === 'session.started') return { type: 'ready' };
  if (body.data.type === 'session.closed') return { type: 'close' };
  return body;
};

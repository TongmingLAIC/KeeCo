globalThis.request = function ({ model, protocol, body }) {
  if (protocol === 'model.realtime' && model === 'tts') {
    if (body.type === 'open') return { type: 'skip', socket: 'synthesis' };
    if (body.type === 'finish') return { type: 'json', data: { type: 'text.done' } };
    if (body.type !== 'json' || !['text.delta', 'text.done'].includes(body.data.type))
      throw Error();
    return body;
  }
  if (protocol === 'dashscope.asr.realtime') {
    if (body.type === 'open') return { type: 'skip', waitForReady: true };
    if (body.type === 'finish') return { type: 'json', data: { type: 'audio.done' } };
    if (body.type !== 'binary') throw Error();
    return body;
  }
  if (body.type === 'open') return { type: 'skip', waitForReady: true };
  if (body.type === 'finish') return { type: 'close' };
  if (body.type === 'binary')
    return { type: 'json', data: { type: 'input_audio_buffer.append', audio: body.data } };
  if (body.data.model || body.data.session?.model || body.data.response?.model) throw Error();
  return body;
};
globalThis.response = function ({ model, protocol, body, finishing }) {
  if (
    protocol === 'model.realtime' &&
    model === 'tts' &&
    finishing &&
    body.data.type === 'audio.done'
  )
    return { type: 'close' };
  const event = body.data;
  if (protocol === 'model.realtime')
    return event.type === 'session.created' ? { type: 'ready' } : body;
  switch (event.type) {
    case 'transcript.created':
      return { type: 'ready' };
    case 'transcript.partial':
      return {
        type: 'json',
        data: { kind: event.is_final ? 'final' : 'partial', text: event.text }
      };
    case 'transcript.done':
      return { type: 'json', data: { kind: 'ended', audioSeconds: Math.ceil(event.duration) } };
    case 'error':
      throw Error();
    default:
      return { type: 'skip' };
  }
};

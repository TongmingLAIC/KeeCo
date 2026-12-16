globalThis.request = function ({ model, protocol, body }) {
  if (protocol === 'dashscope.asr.realtime') {
    if (body.type === 'open')
      return {
        type: 'json',
        waitForReady: true,
        data: {
          type: 'session.update',
          session: {
            type: 'transcription',
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: 24000 },
                turn_detection: null,
                transcription: { model }
              }
            }
          }
        }
      };
    if (body.type === 'finish')
      return { type: 'json', data: { type: 'input_audio_buffer.commit' } };
    if (body.type !== 'binary') throw Error();
  }
  if (protocol === 'model.realtime' && model.startsWith('gpt-realtime-translate')) {
    if (body.type === 'open') return { type: 'skip', socket: 'translation', waitForReady: true };
    if (body.type === 'finish') return { type: 'json', data: { type: 'session.close' } };
    if (body.type === 'binary')
      return {
        type: 'json',
        data: { type: 'session.input_audio_buffer.append', audio: body.data }
      };
  }
  if (protocol === 'model.realtime' && !model.includes('realtime')) {
    if (body.type === 'open') return { type: 'skip', socket: 'responses' };
    if (body.type === 'finish') return { type: 'close' };
    if (body.type !== 'json') throw Error();
    if (body.data.type === 'response.create')
      return { type: 'json', data: { ...body.data, model } };
    if (body.data.type !== 'response.steer') throw Error();
  }
  if (body.type === 'open') return { type: 'skip', waitForReady: true };
  if (body.type === 'finish') return { type: 'close' };
  if (body.type === 'binary')
    return { type: 'json', data: { type: 'input_audio_buffer.append', audio: body.data } };
  if (body.data.model || body.data.session?.model || body.data.response?.model) throw Error();
  return body;
};
globalThis.response = function ({ protocol, body, finishing }) {
  const event = body.data;
  if (event.type === 'session.closed') return { type: 'close' };
  if (protocol === 'model.realtime')
    return event.type === 'session.created' ? { type: 'ready' } : body;
  switch (event.type) {
    case 'session.updated':
      return { type: 'ready' };
    case 'conversation.item.input_audio_transcription.delta':
      return { type: 'json', data: { kind: 'partial', text: event.delta } };
    case 'conversation.item.input_audio_transcription.completed':
      return {
        type: 'json',
        data: {
          kind: 'final',
          text: event.transcript,
          ended: finishing,
          ...(event.usage?.seconds != null && { audioSeconds: Math.ceil(event.usage.seconds) })
        }
      };
    case 'conversation.item.input_audio_transcription.failed':
    case 'error':
      throw Error();
    default:
      return { type: 'skip' };
  }
};

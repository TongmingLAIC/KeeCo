globalThis.request = function ({ protocol, body }) {
  const asr = protocol === 'dashscope.asr.realtime';
  if (body.type === 'open') return { type: 'skip', waitForReady: !asr };
  if (body.type === 'finish')
    return {
      type: 'json',
      data: { type: asr ? 'input_audio_buffer.commit' : 'input_text_buffer.commit' }
    };
  if (asr && body.type === 'binary')
    return { type: 'json', data: { type: 'input_audio_buffer.append', audio: body.data } };
  if (!asr && typeof body.data?.text === 'string')
    return { type: 'json', data: { type: 'input_text_buffer.append', text: body.data.text } };
  throw Error('Expected PCM audio or speech text');
};

globalThis.response = function ({ protocol, body, finishing }) {
  const event = body.data;
  if (event.type === 'error' || event.type.endsWith('.failed') || event.type.endsWith('.error'))
    throw Error('Speech stream interrupted');
  if (protocol === 'model.realtime') {
    if (event.type === 'session.created') return { type: 'ready' };
    if (event.type === 'conversation.item.audio_output.delta')
      return { type: 'binary', data: event.delta };
    if (event.type === 'conversation.item.audio_output.done' && finishing) return { type: 'close' };
  } else {
    if (event.type === 'conversation.item.input_audio_transcription.delta')
      return { type: 'json', data: { kind: 'partial', text: event.delta } };
    if (event.type === 'conversation.item.input_audio_transcription.completed')
      return { type: 'json', data: { kind: 'final', text: event.transcript, ended: finishing } };
  }
  return { type: 'skip' };
};

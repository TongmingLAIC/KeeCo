globalThis.request = function ({ model, protocol, body }) {
  if (protocol === 'openai.audio.speech') {
    if (body.response_format && body.response_format !== 'mp3') throw Error('Select mp3');
    return { model, input: body.input, voice_id: body.voice, response_format: 'mp3' };
  }
  if (protocol === 'dashscope.asr.realtime') {
    if (body.type === 'open')
      return {
        type: 'json',
        waitForReady: true,
        data: {
          type: 'session.update',
          session: { audio_format: { encoding: 'pcm_s16le', sample_rate: 16000 } }
        }
      };
    if (body.type === 'finish') return { type: 'json', data: { type: 'input_audio.end' } };
    if (body.type === 'binary')
      return { type: 'json', data: { type: 'input_audio.append', audio: body.data } };
  } else {
    if (body.type === 'open') return { type: 'skip', waitForReady: true };
    if (body.type === 'finish') return { type: 'json', data: { type: 'input_text.end' } };
    if (typeof body.data?.text === 'string')
      return { type: 'json', data: { type: 'input_text.append', text: body.data.text } };
  }
  throw Error('Expected PCM audio or speech text');
};
globalThis.response = function ({ protocol, body, finishing }) {
  if (protocol === 'openai.audio.speech')
    return { body: { mediaType: 'audio/mpeg', data: body.audio_data } };
  const event = body.data;
  if (event.type === 'error') throw Error('Audio stream interrupted');
  if (protocol === 'dashscope.asr.realtime') {
    if (event.type === 'session.updated') return { type: 'ready' };
    if (event.type === 'transcription.text.delta')
      return { type: 'json', data: { kind: 'partial', text: event.text } };
    if (event.type === 'transcription.done') {
      const seconds = event.usage?.prompt_audio_seconds;
      return {
        type: 'json',
        data: {
          kind: 'final',
          text: event.text,
          ended: true,
          ...(Number.isInteger(seconds) && { audioSeconds: seconds })
        }
      };
    }
  } else {
    if (event.type === 'session.created') return { type: 'ready' };
    if (event.type === 'speech.audio.delta') return { type: 'binary', data: event.audio_data };
    if (event.type === 'speech.audio.done' && finishing) return { type: 'close' };
  }
  return { type: 'skip' };
};

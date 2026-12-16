function audio64(hex) {
  if (typeof hex !== 'string' || !hex.length || hex.length % 2 || /[^a-f0-9]/i.test(hex))
    throw Error('Invalid audio');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const chunks = [];
  let chunk = '';
  for (let i = 0; i < hex.length; i += 6) {
    const count = Math.min(6, hex.length - i);
    const value = parseInt(hex.slice(i, i + count), 16) << ((6 - count) * 4);
    chunk +=
      alphabet[value >>> 18] +
      alphabet[(value >>> 12) & 63] +
      (count >= 4 ? alphabet[(value >>> 6) & 63] : '=') +
      (count === 6 ? alphabet[value & 63] : '=');
    if (chunk.length === 16384) {
      chunks.push(chunk);
      chunk = '';
    }
  }
  chunks.push(chunk);
  return chunks.join('');
}

globalThis.request = function ({ model, protocol, operation, body }) {
  if (protocol === 'openai.audio.transcriptions')
    return { model, file: body.file, response_format: 'json' };
  if (operation === 'model.novita.voice.design') return body;
  if (operation === 'model.novita.speech.long')
    return {
      model,
      text: body.text,
      voice_setting: { voice_id: body.voice_id, speed: body.speed ?? 1 }
    };
  if (model === 's1')
    return {
      model,
      text: body.input,
      format: body.response_format ?? 'mp3',
      ...(body.voice && { reference_id: body.voice }),
      ...(body.speed != null && { prosody: { speed: body.speed } })
    };
  if (model === 'bland-btts') {
    if (body.response_format && body.response_format !== 'wav') throw Error('Expected WAV');
    return { text: body.input, voice: body.voice, audio: { container: 'wav' } };
  }
  if (model === 'inworld-tts-2') {
    if (body.response_format && body.response_format !== 'mp3') throw Error('Expected MP3');
    return {
      modelId: model,
      text: body.input,
      voiceId: body.voice,
      audioConfig: { audioEncoding: 'MP3' }
    };
  }
  if (!['speech-2.8-hd', 'speech-2.8-turbo'].includes(model)) throw Error('Unknown speech model');
  return {
    model,
    text: body.input,
    stream: false,
    voice_setting: { voice_id: body.voice, speed: body.speed ?? 1 },
    audio_setting: { format: body.response_format ?? 'mp3' },
    output_format: 'hex'
  };
};

globalThis.response = function ({ protocol, operation, body, pending }) {
  if (body.base_resp && body.base_resp.status_code !== 0) throw Error('Speech service failed');
  if (protocol === 'openai.audio.transcriptions') {
    if (typeof body.text !== 'string') throw Error('Missing transcript');
    return { body: { text: body.text, ...(body.duration != null && { duration: body.duration }) } };
  }
  if (operation === 'model.novita.voice.design')
    return { body: { voice_id: body.voice_id, data: audio64(body.trial_audio) } };
  if (operation === 'model.novita.speech.long') {
    const id = (value) => {
      if (
        !(typeof value === 'string' || Number.isSafeInteger(value)) ||
        !/^\d+$/.test(String(value))
      )
        throw Error('Invalid ID');
      return String(value);
    };
    if (pending?.file_id) {
      if (id(body.file?.file_id) !== pending.file_id) throw Error('File mismatch');
      const url = body.file.download_url;
      if (
        typeof url !== 'string' ||
        !/^https:\/\/[a-z0-9][a-z0-9.-]*(?::\d{1,5})?\/[^\s\\]+$/i.test(url)
      )
        throw Error('Invalid download URL');
      return { body: { task_id: pending.id, file_id: pending.file_id, url } };
    }
    const task_id = id(body.task_id);
    if (!pending) return { pending: { id: task_id } };
    if (task_id !== pending.id) throw Error('Task mismatch');
    const status = body.status?.toLowerCase();
    if (status === 'processing') return { pending };
    if (status !== 'success') throw Error('Speech task failed');
    return { pending: { id: task_id, file_id: id(body.file_id) } };
  }
  if (body.audioContent) return { body: { mediaType: 'audio/mpeg', data: body.audioContent } };
  const format = body.extra_info?.audio_format ?? 'mp3';
  return {
    body: {
      mediaType: 'audio/' + (format === 'mp3' ? 'mpeg' : format),
      data: audio64(body.data.audio)
    }
  };
};
globalThis.poll = function ({ pending }) {
  return pending.file_id ? { file_id: pending.file_id } : { id: pending.id };
};

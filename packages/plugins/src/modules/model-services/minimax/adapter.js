globalThis.request = function ({ model, protocol, operation, body }) {
  switch (protocol) {
    case 'openai.images.edits': {
      const { image, mask, prompt, size, n, response_format } = body;
      if (mask) throw Error('Unsupported mask');
      const images = [image ?? body['image[]']].flat().map((file) => {
        if (!file.mediaType?.startsWith('image/') || !file.data) throw Error('Invalid image');
        return { image_url: 'data:' + file.mediaType + ';base64,' + file.data };
      });
      if (images.length > 16) throw Error('Too many images');
      return {
        model,
        prompt,
        images,
        ...(size && { size }),
        ...(n && { n: Number(n) }),
        ...(response_format && { response_format })
      };
    }
    case 'openai.audio.transcriptions': {
      const { file, response_format = 'json' } = body;
      if (!['json', 'verbose_json'].includes(response_format) || body.language)
        throw Error('Unsupported transcription option');
      return { model, file, response_format };
    }
    case 'openai.audio.speech': {
      const { input, voice, response_format = 'mp3', speed } = body;
      if (!['mp3', 'wav', 'flac'].includes(response_format))
        throw Error('Unsupported audio encoding');
      return {
        model,
        text: input,
        stream: false,
        output_format: 'hex',
        voice_setting: { voice_id: voice, ...(speed != null && { speed }) },
        audio_setting: { format: response_format }
      };
    }
    default:
      if (operation === 'model.minimax.tokens') return { model, input: body.text };
      if (operation === 'model.minimax.lyrics')
        return { mode: 'write_full_song', prompt: body.prompt };
      return { model, prompt: body.prompt, lyrics: body.lyrics, output_format: 'url' };
  }
};

function base64(hex) {
  if (!hex || hex.length % 2 || /[^a-f0-9]/i.test(hex)) throw Error('Invalid audio');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let result = '';
  for (let i = 0; i < hex.length; i += 6) {
    const chunk = hex.slice(i, i + 6);
    const n = parseInt(chunk.padEnd(6, '0'), 16);
    result +=
      alphabet[n >> 18] +
      alphabet[(n >> 12) & 63] +
      (chunk.length >= 4 ? alphabet[(n >> 6) & 63] : '=') +
      (chunk.length === 6 ? alphabet[n & 63] : '=');
  }
  return result;
}

globalThis.response = function ({ protocol, operation, body }) {
  if (body.error || (body.base_resp && body.base_resp.status_code !== 0))
    throw Error('MiniMax request failed');
  switch (protocol) {
    case 'openai.images.edits':
      if (!body.data?.length) throw Error('Missing image');
      return { body };
    case 'openai.audio.transcriptions':
      if (typeof body.text !== 'string') throw Error('Missing transcript');
      return { body };
    case 'openai.audio.speech': {
      const format = body.extra_info.audio_format;
      const mediaType = { mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac' }[format];
      return { body: { mediaType, data: base64(body.data.audio) } };
    }
    default:
      if (operation === 'model.minimax.tokens')
        return { body: { input_tokens: body.input_tokens } };
      if (operation === 'model.minimax.lyrics')
        return { body: { song_title: body.song_title, lyrics: body.lyrics } };
      return { body: { url: body.data.audio } };
  }
};

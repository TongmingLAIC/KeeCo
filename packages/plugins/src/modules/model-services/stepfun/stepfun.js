globalThis.request = function ({ protocol, operation, body, model, eventId }) {
  if (protocol === 'model.realtime') {
    if (body.type === 'open') return { type: 'skip' };
    if (body.type === 'finish') return { type: 'close' };
    if (
      body.type !== 'json' ||
      typeof body.data.type !== 'string' ||
      body.data.model ||
      body.data.session?.model
    )
      throw Error('Expected a session event');
    return { type: 'json', data: { ...body.data, event_id: eventId } };
  }
  if (protocol === 'dashscope.asr.realtime') {
    if (body.type === 'open')
      return {
        type: 'json',
        waitForReady: true,
        data: {
          event_id: eventId,
          type: 'session.update',
          session: {
            audio: {
              input: {
                format: { type: 'pcm', codec: 'pcm_s16le', rate: 16000, bits: 16, channel: 1 },
                transcription: { model }
              }
            }
          }
        }
      };
    if (body.type === 'finish')
      return { type: 'json', data: { event_id: eventId, type: 'input_audio_buffer.commit' } };
    if (body.type !== 'binary') throw Error('Expected PCM audio');
    return {
      type: 'json',
      data: { event_id: eventId, type: 'input_audio_buffer.append', audio: body.data }
    };
  }
  if (protocol === 'openai.audio.transcriptions') {
    if (body.response_format && body.response_format !== 'json')
      throw Error('Expected JSON transcription');
    return {
      model,
      file: body.file,
      response_format: 'json',
      ...(body.hotwords && { hotwords: body.hotwords })
    };
  }
  if (protocol === 'openai.audio.speech') {
    const scripts = body.scripts ?? [{ text: body.input }];
    return {
      model,
      task: 'text_to_audio',
      scripts,
      ...(body.instruction && { instruction: body.instruction }),
      ...(body.roles && { roles: body.roles }),
      response_format: body.response_format ?? 'mp3',
      stream_format: 'audio',
      ...(body.speed != null && { speed: body.speed })
    };
  }
  if (operation === 'model.stepfun.estimate') return { model, messages: body.messages };
  if (operation === 'model.stepfun.asr') {
    const { enable_channel_split, enable_speaker_info, ...audio } = body;
    if (
      !/^https:\/\//i.test(audio.url) ||
      (audio.format === 'raw' && !audio.rate) ||
      (enable_channel_split && audio.channel !== 2)
    )
      throw Error('Invalid audio');
    return {
      audio,
      request: {
        model_name: model,
        show_utterances: true,
        enable_channel_split: enable_channel_split ?? false,
        enable_speaker_info: enable_speaker_info ?? false
      }
    };
  }
  if (operation === 'model.stepfun.music') {
    const { reference_audio, separate_audio, ...options } = body;
    if (
      (body.task === 'music_cover') !== Boolean(reference_audio) ||
      (body.task === 'vocal_to_music') !== Boolean(separate_audio) ||
      (body.task !== 'text_to_music' && !body.lyrics) ||
      (body.lyrics && body.instrumental) ||
      (body.lyrics_rewrite && body.disable_caption_rewrite)
    )
      throw Error('Invalid music input');
    return {
      model_id: model,
      response_format: 'mp3',
      ...options,
      ...(reference_audio && { song_audio: reference_audio.data }),
      ...(separate_audio && { vocal_audio: separate_audio.data })
    };
  }
  throw Error('Unsupported StepFun request');
};

globalThis.response = function ({ protocol, operation, body, pending, finishing }) {
  if (protocol === 'model.realtime') return body;
  if (protocol === 'openai.audio.transcriptions' && typeof body.text === 'string')
    return { body: { text: body.text } };
  if (protocol === 'dashscope.asr.realtime') {
    const event = body.data;
    if (event.type === 'session.updated') return { type: 'ready' };
    if (event.type === 'error') return { type: 'json', data: { kind: 'error' } };
    if (event.type === 'conversation.item.input_audio_transcription.delta' && event.text)
      return { type: 'json', data: { kind: 'partial', text: event.text } };
    if (event.type === 'conversation.item.input_audio_transcription.completed')
      return {
        type: 'json',
        data: event.transcript
          ? { kind: 'final', text: event.transcript, ended: finishing === true }
          : { kind: 'ended' }
      };
    return { type: 'skip' };
  }
  if (operation === 'model.stepfun.estimate') return { body: { tokens: body.data.total_tokens } };
  if (body.status === 'FAILED') throw Error('StepFun task failed');
  if (!pending) {
    if (!body.task_id || typeof body.task_id !== 'string') throw Error('Expected a task ID');
    return { pending: { task_id: body.task_id } };
  }
  if (body.status === 'PENDING' || body.status === 'RUNNING') return { pending };
  if (operation === 'model.stepfun.asr') {
    const channels = body.result.map(({ text, utterances }) => ({
      text,
      ...(utterances && {
        utterances: utterances.map(({ text, start_time, end_time, speaker }) => ({
          text,
          start_time,
          end_time,
          ...(speaker?.id && { speaker: speaker.id })
        }))
      })
    }));
    return { body: { duration: body.duration, channels } };
  }
  if (operation === 'model.stepfun.music' && body.status === 'SUCCESS')
    return {
      body: {
        data: body.audio,
        format: body.response_format,
        lyrics: body.rewritten_lyrics ?? body.lyrics ?? '',
        caption: body.rewritten_caption ?? body.caption ?? ''
      }
    };
  throw Error('Invalid StepFun response');
};
globalThis.poll = function ({ pending }) {
  return { task_id: pending.task_id };
};

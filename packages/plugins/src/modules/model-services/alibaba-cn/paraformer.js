globalThis.request = function ({ model, sessionId, body }) {
  if (body.type === 'binary') return body;
  const header = { task_id: sessionId, streaming: 'duplex' };
  if (body.type === 'finish')
    return {
      type: 'json',
      data: { header: { ...header, action: 'finish-task' }, payload: { input: {} } }
    };
  if (body.type !== 'open') throw new Error('Expected PCM audio');
  return {
    type: 'json',
    waitForReady: true,
    data: {
      header: { ...header, action: 'run-task' },
      payload: {
        task_group: 'audio',
        task: 'asr',
        function: 'recognition',
        model,
        input: {},
        parameters: { format: 'pcm', sample_rate: 16000, heartbeat: true }
      }
    }
  };
};

globalThis.response = function ({ sessionId, body }) {
  if (body.type !== 'json') throw new Error('Expected a transcription event');
  const { header, payload } = body.data;
  if (header.task_id !== sessionId) throw new Error('Unexpected transcription task');
  if (header.event === 'task-started') return { type: 'ready' };
  if (header.event === 'task-failed') return { type: 'json', data: { kind: 'error' } };
  const audioSeconds = payload?.usage?.duration;
  const usage = audioSeconds == null ? {} : { audioSeconds };
  if (header.event === 'task-finished') return { type: 'json', data: { kind: 'ended', ...usage } };
  if (header.event === 'result-generated') {
    const sentence = payload?.output?.sentence;
    if (sentence?.text && !sentence.heartbeat)
      return {
        type: 'json',
        data: {
          kind: sentence.sentence_end ? 'final' : 'partial',
          text: sentence.text,
          ...usage
        }
      };
    if (audioSeconds != null) return { type: 'json', data: { kind: 'usage', audioSeconds } };
  }
  return { type: 'skip' };
};

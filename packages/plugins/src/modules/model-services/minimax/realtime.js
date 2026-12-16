globalThis.request = function ({ model, body }) {
  if (body.type === 'open') return { type: 'skip', waitForReady: true };
  if (body.type === 'finish') return { type: 'json', data: { event: 'task_finish' } };
  if (body.type !== 'json') throw Error('Expected a synthesis event');
  const { event, text, voice_setting, audio_setting } = body.data;
  if (event === 'task_start') {
    if (body.data.model && body.data.model !== model) throw Error('Model mismatch');
    return {
      type: 'json',
      data: { event, model, voice_setting, ...(audio_setting && { audio_setting }) }
    };
  }
  if (event === 'task_continue' && typeof text === 'string')
    return { type: 'json', data: { event, text } };
  if (event === 'task_finish') return { type: 'json', data: { event } };
  throw Error('Unknown synthesis event');
};
globalThis.response = function ({ body }) {
  if (body.type !== 'json' || !body.data?.event || body.data.event === 'task_failed')
    throw Error('Synthesis failed');
  if (body.data.event === 'connected_success') return { type: 'ready' };
  if (body.data.event === 'task_finished') return { type: 'close' };
  return body;
};

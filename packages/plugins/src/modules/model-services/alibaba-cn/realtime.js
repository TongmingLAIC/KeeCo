globalThis.request = function ({ model, eventId, body }) {
  if (body.type === 'open') return { type: 'skip', waitForReady: true };
  if (body.type === 'finish') {
    if (model.includes('omni')) return { type: 'close' };
    return { type: 'json', data: { event_id: eventId, type: 'session.finish' } };
  }
  if (body.type === 'binary')
    return {
      type: 'json',
      data: { event_id: eventId, type: 'input_audio_buffer.append', audio: body.data }
    };
  const event = body.data;
  if (
    body.type !== 'json' ||
    typeof event?.type !== 'string' ||
    event.model ||
    event.session?.model ||
    event.response?.model
  )
    throw Error('Invalid Qwen event');
  return { type: 'json', data: { event_id: eventId, ...event } };
};
globalThis.response = function ({ body }) {
  if (body.type !== 'json' || typeof body.data?.type !== 'string')
    throw Error('Invalid Qwen event');
  if (body.data.type === 'session.created') return { type: 'ready' };
  if (body.data.type === 'session.finished') return { type: 'close' };
  return body;
};

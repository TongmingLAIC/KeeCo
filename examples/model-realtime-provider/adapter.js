globalThis.request = function ({ model, protocol, sessionId, body }) {
  if (body.type === 'open') {
    const data = { action: 'start', engine: model, id: sessionId };
    if (protocol === 'dashscope.asr.realtime') {
      data.audio = { codec: 'pcm16le', sampleRate: 16000, channels: 1 };
    }
    return { type: 'json', data, waitForReady: true };
  }
  if (body.type === 'finish') {
    return { type: 'json', data: { action: 'stop', id: sessionId } };
  }
  return body;
};

globalThis.response = function ({ protocol, body }) {
  if (body.type === 'binary') return body;
  const event = body.data.event;
  if (event === 'started') return { type: 'ready' };
  if (protocol === 'model.realtime') {
    if (event === 'ended') return { type: 'close' };
    return body;
  }
  if (event === 'ended' || event === 'error') return { type: 'json', data: { kind: event } };
  if (event === 'usage') {
    return { type: 'json', data: { kind: 'usage', audioSeconds: body.data.seconds } };
  }
  if (event === 'partial' || event === 'final') {
    return { type: 'json', data: { kind: event, text: body.data.transcript } };
  }
  return { type: 'skip' };
};

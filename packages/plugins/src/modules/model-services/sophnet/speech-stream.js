globalThis.request = function ({ body }) {
  if (body.type === 'open') return { type: 'skip', waitForReady: true };
  if (body.type === 'finish') return { type: 'text', data: 'BYE' };
  if (body.type !== 'binary') throw Error();
  return body;
};
globalThis.response = function ({ body }) {
  const result = body.data;
  if (result.status === 'ok' && result.text === undefined) return { type: 'ready' };
  if (typeof result.text !== 'string') throw Error();
  return {
    type: 'json',
    data: { kind: result.is_sentence_end ? 'final' : 'partial', text: result.text }
  };
};

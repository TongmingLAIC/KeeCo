const MAX_WORKER_ERROR = 240;

/** Worker failure text, cut without splitting an emoji. */
export function boundedWorkerError(message) {
  const text = String(message);
  if (text.length <= MAX_WORKER_ERROR) return text;
  let end = MAX_WORKER_ERROR;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

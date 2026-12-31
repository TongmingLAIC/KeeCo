/**
 * Creates a client request key used only for backend idempotency reservation.
 * Domain resource IDs are always returned by the backend and must never use this value.
 */
export function createClientIdempotencyKey(operation: string) {
  const scope = operation.trim();
  if (!scope) throw new Error('幂等操作是必填项。');
  return `${scope}:${createClientRandomHex(16)}`;
}

/** Opaque correlation token for client refs and request matching, never a domain resource ID. */
export function createClientCorrelationToken() {
  return `client:${createClientRandomHex(16)}`;
}

function createClientRandomHex(size: number) {
  const bytes = new Uint8Array(size);
  fillRandomBytes(bytes);
  return toHex(bytes);
}

function fillRandomBytes(bytes: Uint8Array<ArrayBuffer>) {
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
    return;
  }
  const fallback = `${Date.now()}-${Math.random()}`;
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = fallback.charCodeAt(index % fallback.length) ^ index;
  }
}

function toHex(bytes: Uint8Array) {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
}

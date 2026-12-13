import { ProviderHttpError } from '@keeco/model-adapters';

/** Caller supplies a public-network-only transport. Provider credentials never accompany media URLs. */
export async function readProviderMedia(
  fetchMedia: typeof fetch,
  url: string,
  limit: number,
  signal?: AbortSignal
) {
  const deadline = AbortSignal.timeout(30_000);
  const response = await fetchMedia(url, {
    redirect: 'manual',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline
  });
  const reader = response.body?.getReader();
  const reject = () =>
    new ProviderHttpError(
      'provider_invalid_response',
      400,
      'Provider media could not be read within its limits'
    );
  if (!response.ok || !reader) {
    await reader?.cancel();
    throw reject();
  }
  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim();
  const length = Number(response.headers.get('content-length'));
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (!mediaType || length > limit) throw reject();
    for (;;) {
      signal?.throwIfAborted();
      deadline.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > limit) throw reject();
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return { bytes, mediaType };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

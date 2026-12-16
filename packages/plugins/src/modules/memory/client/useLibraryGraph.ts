import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { apiErrorFromResponse, apiResponse } from '@keeco/shared/api/client';
import { libraryGraphSchema } from '../library-content';

const overview = libraryGraphSchema.extend({ view: z.literal('graph') });
type Overview = z.infer<typeof overview>;
const frame = z.union([
  z.strictObject({ preview: overview }),
  z.strictObject({ result: overview }),
  z.strictObject({ error: z.strictObject({ code: z.string(), status: z.int().min(400).max(599) }) })
]);
const mediaType = 'application/x-ndjson';
const frameLimit = 16 * 1024 * 1024;
const streamLimit = 128 * 1024 * 1024;

export async function readGraphResponse(
  response: Response,
  signal: AbortSignal,
  preview: (data: Overview) => void
) {
  if (!response.ok) throw await apiErrorFromResponse(response);
  const streamed =
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === mediaType;
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing graph response');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let lineBytes = 0;
  let received = 0;
  let result: Overview | undefined;
  const accept = async (line: string) => {
    if (result) throw new Error('Unexpected frame after graph result');
    const message = frame.parse(JSON.parse(line));
    if ('error' in message)
      throw await apiErrorFromResponse(
        Response.json({ error: { code: message.error.code } }, { status: message.error.status })
      );
    if ('result' in message) result = message.result;
    else preview(message.preview);
  };
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      received += value.byteLength;
      if (received > (streamed ? streamLimit : frameLimit))
        throw new Error('Graph response exceeds limit');
      let start = 0;
      while (start < value.byteLength) {
        const end = streamed ? value.indexOf(10, start) : -1;
        const next = end < 0 ? value.byteLength : end;
        lineBytes += next - start;
        if (lineBytes > frameLimit) throw new Error('Graph frame exceeds limit');
        pending += decoder.decode(value.subarray(start, next), { stream: end < 0 });
        if (end < 0) break;
        if (pending.trim()) await accept(pending);
        pending = '';
        lineBytes = 0;
        start = end + 1;
      }
    }
    pending += decoder.decode();
    signal.throwIfAborted();
    if (!streamed) return overview.parse(JSON.parse(pending));
    if (pending.trim()) await accept(pending);
    if (!result) throw new Error('Graph stream ended before its result');
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function useLibraryGraph(installationId: string, identity: string, enabled: boolean) {
  const current = useRef<AbortSignal | undefined>(undefined);
  const [preview, setPreview] = useState<{
    identity: string;
    installationId: string;
    signal: AbortSignal;
    data: Overview;
  }>();
  const query = useQuery({
    queryKey: ['linkeemem-content', identity, installationId, enabled ? { view: 'graph' } : null],
    queryFn: async ({ signal }) => {
      current.current = signal;
      try {
        const response = await apiResponse(
          `/api/v1/standard-plugins/mcp-registrations/${encodeURIComponent(installationId)}/library-content`,
          {
            method: 'POST',
            body: { view: 'graph', complete: true },
            headers: { Accept: mediaType },
            signal
          }
        );
        return await readGraphResponse(response, signal, (data) => {
          if (current.current === signal && !signal.aborted)
            setPreview({ identity, installationId, signal, data });
        });
      } finally {
        if (current.current === signal) current.current = undefined;
        setPreview((previous) => (previous?.signal === signal ? undefined : previous));
      }
    },
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: true
  });
  const partial =
    preview &&
    preview.identity === identity &&
    preview.installationId === installationId &&
    preview.signal === current.current &&
    !preview.signal.aborted
      ? preview.data
      : undefined;
  return {
    query,
    graph: enabled && !query.isError ? (query.isFetching ? partial : query.data) : undefined
  };
}

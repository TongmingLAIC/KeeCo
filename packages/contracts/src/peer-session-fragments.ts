import { z } from 'zod';
import { decodeBase64Text, encodeBase64Text } from './base64.js';
import { MOBILE_RESULT_MAX_BYTES } from './mobile-transfer.js';
import { sha256BytesHex } from './sha256.js';

// The base64 body and its JSON envelope must both fit a 64 KiB peer.
const chunkSize = 32 * 1024;
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const peerReadFragmentSchema = z
  .strictObject({
    offset: z.number().int().nonnegative().lt(MOBILE_RESULT_MAX_BYTES),
    digest: digestSchema.optional()
  })
  .refine(({ offset, digest }) => offset === 0 || digest !== undefined);
type FragmentRequest = z.infer<typeof peerReadFragmentSchema>;
type Response = { status: number; body: unknown };
const fragmentSchema = z.strictObject({
  offset: z.number().int().nonnegative(),
  total: z.number().int().positive().max(MOBILE_RESULT_MAX_BYTES),
  digest: digestSchema,
  data: z
    .string()
    .min(1)
    .max(Math.ceil(chunkSize / 3) * 4)
});

/** The caller reauthorizes the original GET on every fragment, including the last. */
export function fragmentPeerSessionRead(request: FragmentRequest, response: Response): Response {
  if (response.status !== 200) return response;
  const json = JSON.stringify(response.body);
  const tooLarge = { status: 413, body: { code: 'peer_response_too_large' } };
  if (json.length > MOBILE_RESULT_MAX_BYTES) return tooLarge;
  const bytes = new TextEncoder().encode(json);
  if (bytes.length > MOBILE_RESULT_MAX_BYTES) return tooLarge;
  const digest = sha256BytesHex(bytes);
  if (request.digest && request.digest !== digest)
    return { status: 409, body: { code: 'peer_read_changed' } };
  if (request.offset >= bytes.length) return { status: 416, body: { code: 'peer_range_invalid' } };
  return {
    status: 206,
    body: {
      offset: request.offset,
      total: bytes.length,
      digest,
      data: encodeBase64Text(bytes.subarray(request.offset, request.offset + chunkSize))
    }
  };
}

export async function readPeerSessionFragments(
  read: (part: FragmentRequest) => Promise<Response>
): Promise<Response> {
  let offset = 0;
  let content: Uint8Array | undefined;
  let digest: string | undefined;
  const invalid = { status: 502, body: { code: 'peer_response_invalid' } };
  for (;;) {
    const response = await read(digest ? { offset, digest } : { offset });
    if (response.status !== 206) return response;
    const parsed = fragmentSchema.safeParse(response.body);
    if (!parsed.success) return invalid;
    const part = parsed.data;
    if (
      part.offset !== offset ||
      (digest && (part.digest !== digest || part.total !== content?.length))
    )
      return invalid;
    content ??= new Uint8Array(part.total);
    digest = part.digest;
    const bytes = decodeBase64Text(part.data);
    if (
      bytes.length !== Math.min(chunkSize, content.length - offset) ||
      encodeBase64Text(bytes) !== part.data
    )
      return invalid;
    content.set(bytes, offset);
    offset += bytes.length;
    if (offset === content.length) {
      if (sha256BytesHex(content) !== digest) return invalid;
      try {
        return {
          status: 200,
          body: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content))
        };
      } catch {
        return invalid;
      }
    }
  }
}

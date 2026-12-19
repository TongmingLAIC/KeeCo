import type { EmbeddingClient, EmbeddingResponse, NativeModelCall } from '@keeco/agent-protocol';
import { decodeBase64Text } from '@keeco/contracts/base64';
import { ProviderHttpError } from './errors.js';
import { classifyHttpFailure } from './http.js';
import { asRecord } from './parse.js';
import { multimodalEmbeddingItems } from './multimodal-embeddings.js';

function invalid(message: string): never {
  throw new ProviderHttpError('provider_invalid_response', 400, message);
}

export function validateEmbeddingInput(body: Record<string, unknown>): number {
  const input = body['input'];
  if (
    Array.isArray(input) &&
    input.some((item) => item && typeof item === 'object' && !Array.isArray(item))
  )
    return multimodalEmbeddingItems(body).length;
  const text = (value: unknown) => typeof value === 'string' && value.length > 0;
  const tokens = (value: unknown) =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((token) => Number.isSafeInteger(token) && token >= 0);
  let count: number;
  if (text(input) || tokens(input)) count = 1;
  else if (Array.isArray(input) && input.length && (input.every(text) || input.every(tokens)))
    count = input.length;
  else invalid('Embedding input must contain non-empty text or token sequences');
  if (
    body['dimensions'] !== undefined &&
    (!Number.isSafeInteger(body['dimensions']) || Number(body['dimensions']) < 1)
  )
    invalid('Embedding dimensions must be a positive integer');
  if (
    body['encoding_format'] !== undefined &&
    !['float', 'base64'].includes(String(body['encoding_format']))
  )
    invalid('Unsupported embedding encoding');
  if (body['stream'] === true) invalid('Embedding requests do not stream');
  return count;
}

export function validateEmbeddingResponse(
  value: unknown,
  request: Record<string, unknown>
): EmbeddingResponse {
  const count = validateEmbeddingInput(request);
  const body = asRecord(value);
  if (
    !body ||
    !Array.isArray(body['data']) ||
    body['data'].length !== count ||
    typeof body['model'] !== 'string'
  )
    throw new ProviderHttpError(
      'provider_invalid_response',
      502,
      'Embedding response has an invalid shape'
    );
  const indexes = new Set<number>();
  let dimension = typeof request['dimensions'] === 'number' ? request['dimensions'] : undefined;
  const data = body['data']
    .map((item: unknown) => {
      const row = asRecord(item);
      const index = row?.['index'];
      const embedding = row?.['embedding'];
      if (
        typeof index !== 'number' ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= count ||
        indexes.has(index)
      )
        throw new ProviderHttpError(
          'provider_invalid_response',
          502,
          'Embedding response indexes do not match the input'
        );
      indexes.add(index);
      let vector: number[];
      if (request['encoding_format'] === 'base64') {
        if (
          typeof embedding !== 'string' ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(embedding)
        )
          throw new ProviderHttpError('provider_invalid_response', 502, 'Invalid base64 embedding');
        const bytes = decodeBase64Text(embedding);
        if (bytes.length % 4 !== 0)
          throw new ProviderHttpError(
            'provider_invalid_response',
            502,
            'Invalid embedding byte length'
          );
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        vector = Array.from({ length: bytes.length / 4 }, (_, i) => view.getFloat32(i * 4, true));
      } else if (Array.isArray(embedding)) vector = embedding as number[];
      else
        throw new ProviderHttpError('provider_invalid_response', 502, 'Invalid embedding encoding');
      dimension ??= vector.length;
      if (
        !dimension ||
        vector.length !== dimension ||
        vector.some((n) => typeof n !== 'number' || !Number.isFinite(n))
      )
        throw new ProviderHttpError(
          'provider_invalid_response',
          502,
          'Embedding vector dimension or values are invalid'
        );
      return { index, embedding: embedding as number[] | string };
    })
    .sort((left, right) => left.index - right.index);
  const usage = asRecord(body['usage']);
  const inputTokens = usage?.['prompt_tokens'];
  const totalTokens = usage?.['total_tokens'];
  if (
    usage &&
    (!Number.isSafeInteger(inputTokens) ||
      Number(inputTokens) < 0 ||
      !Number.isSafeInteger(totalTokens) ||
      Number(totalTokens) < Number(inputTokens))
  )
    throw new ProviderHttpError('provider_invalid_response', 502, 'Embedding usage is invalid');
  return {
    model: body['model'],
    data,
    ...(usage
      ? { usage: { inputTokens: Number(inputTokens), totalTokens: Number(totalTokens) } }
      : {})
  };
}

/** Internal indexing and retrieval use the same authorized native operation as the public API. */
export function createEmbeddingClient(
  call: NativeModelCall,
  binding: {
    tenantId: string;
    userId: string;
    modelIdentifier: string;
  }
): EmbeddingClient {
  return {
    async embed(request) {
      const body = {
        input: request.input,
        ...(request.dimensions !== undefined ? { dimensions: request.dimensions } : {}),
        ...(request.encodingFormat ? { encoding_format: request.encodingFormat } : {}),
        ...(request.task ? { task: request.task } : {})
      };
      validateEmbeddingInput(body);
      const protocol =
        request.protocol ??
        (Array.isArray(request.input) &&
        request.input.some((item) => item && typeof item === 'object' && !Array.isArray(item))
          ? 'multimodal.embeddings'
          : 'openai.embeddings');
      const response = await call({
        ...binding,
        request: {
          protocol,
          body,
          ...(request.signal ? { signal: request.signal } : {})
        }
      });
      const httpResponse = new Response(response.body, {
        status: response.status,
        headers: response.headers
      });
      if (!httpResponse.ok) {
        throw await classifyHttpFailure(httpResponse, 'https://embedding.invalid', protocol);
      }
      let parsed: unknown;
      try {
        parsed = await httpResponse.json();
      } catch {
        throw new ProviderHttpError(
          'provider_invalid_response',
          502,
          'Embedding response is not valid JSON'
        );
      }
      return validateEmbeddingResponse(parsed, body);
    }
  };
}

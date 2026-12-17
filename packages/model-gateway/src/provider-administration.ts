import { sha256Hex } from '@keeco/contracts/sha256';
import {
  modelApiKeyHeaders,
  type ModelProviderAdministrationRequest,
  type ModelProviderEndpointDirectory,
  type ModelProviderOrganizationUsage,
  type ModelProviderQueryProtocol,
  type modelProviderQueryProtocols
} from '@keeco/contracts/model-service-interfaces';
import { z } from 'zod';
import { CatalogError } from './catalog/types.js';

type Administration = Extract<
  (typeof modelProviderQueryProtocols)[ModelProviderQueryProtocol],
  { credentialPurpose: 'administration' }
>;
type Read = (url: string, init: RequestInit) => Promise<unknown>;
type Usage = ModelProviderOrganizationUsage['buckets'][number];
type Endpoint = ModelProviderEndpointDirectory['endpoints'][number];

function invalidResponse(): never {
  throw new CatalogError('modelhub_unavailable', 502, '供应商管理接口返回的数据格式或分页无效。');
}

const count = z.int().nonnegative();
const timestamp = z.iso.datetime({ offset: true });
const cursor = z.string().min(1).max(2048);
const usagePage = z.object({
  data: z.array(z.unknown()).max(32),
  has_more: z.boolean(),
  next_page: cursor.nullish()
});
const openAI = z.object({
  start_time: count,
  end_time: count,
  results: z.array(
    z.object({
      input_tokens: count,
      input_cached_tokens: count.nullish(),
      input_cache_write_tokens: count.nullish(),
      output_tokens: count,
      num_model_requests: count
    })
  )
});
const anthropic = z.object({
  starting_at: timestamp,
  ending_at: timestamp,
  results: z.array(
    z.object({
      uncached_input_tokens: count,
      cache_read_input_tokens: count,
      cache_creation: z.object({
        ephemeral_5m_input_tokens: count,
        ephemeral_1h_input_tokens: count
      }),
      output_tokens: count
    })
  )
});

function usageBucket(value: unknown, unix: boolean): Usage {
  let start: number, end: number;
  let inputTokens = 0,
    outputTokens = 0,
    cacheReadTokens = 0,
    cacheWriteTokens = 0;
  let requests: number | null = 0;
  if (unix) {
    const bucket = openAI.safeParse(value);
    if (!bucket.success) return invalidResponse();
    start = bucket.data.start_time * 1000;
    end = bucket.data.end_time * 1000;
    for (const row of bucket.data.results) {
      inputTokens += row.input_tokens;
      outputTokens += row.output_tokens;
      cacheReadTokens += row.input_cached_tokens ?? 0;
      cacheWriteTokens += row.input_cache_write_tokens ?? 0;
      requests += row.num_model_requests;
    }
  } else {
    const bucket = anthropic.safeParse(value);
    if (!bucket.success) return invalidResponse();
    start = Date.parse(bucket.data.starting_at);
    end = Date.parse(bucket.data.ending_at);
    requests = null;
    for (const row of bucket.data.results) {
      inputTokens += row.uncached_input_tokens;
      outputTokens += row.output_tokens;
      cacheReadTokens += row.cache_read_input_tokens;
      cacheWriteTokens +=
        row.cache_creation.ephemeral_5m_input_tokens + row.cache_creation.ephemeral_1h_input_tokens;
    }
    inputTokens += cacheReadTokens + cacheWriteTokens;
  }
  if (
    !Number.isFinite(new Date(end).getTime()) ||
    !(start < end) ||
    cacheReadTokens + cacheWriteTokens > inputTokens ||
    ![inputTokens, outputTokens, requests ?? 0].every(Number.isSafeInteger)
  )
    return invalidResponse();
  return {
    from: new Date(start).toISOString(),
    to: new Date(end).toISOString(),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    requests
  };
}

async function readUsage(
  codec: Extract<Administration, { scope: 'organization' }>,
  request: Extract<ModelProviderAdministrationRequest, { adminKey: string }>,
  read: Read
) {
  const { window, pagination } = codec;
  const url = new URL(codec.administrationBaseUrl + codec.path);
  const unix = window.encoding === 'unix-seconds';
  const encode = (value: string) => (unix ? String(Date.parse(value) / 1000) : value);
  url.searchParams.set(window.from, encode(request.from));
  url.searchParams.set(window.to, encode(request.to));
  url.searchParams.set('bucket_width', '1d');
  url.searchParams.set('limit', '31');
  const headers = {
    ...modelApiKeyHeaders(codec.authentication, request.adminKey),
    ...('headers' in codec && codec.headers)
  };
  const buckets: Usage[] = [];
  const cursors = new Set<string>();
  while (cursors.size < 32) {
    const page = usagePage.safeParse(await read(url.href, { method: codec.method, headers }));
    if (!page.success || buckets.length + page.data.data.length > 32) return invalidResponse();
    for (const row of page.data.data) {
      const bucket = usageBucket(row, unix);
      const prior = buckets.at(-1);
      if (
        (prior && prior.to > bucket.from) ||
        Date.parse(bucket.to) <= Date.parse(request.from) ||
        Date.parse(bucket.from) >= Date.parse(request.to)
      )
        return invalidResponse();
      buckets.push(bucket);
    }
    if (!page.data[pagination.more]) return buckets;
    const next = page.data[pagination.response];
    if (!next || cursors.has(next) || next.includes(request.adminKey)) return invalidResponse();
    cursors.add(next);
    url.searchParams.set(pagination.request, next);
  }
  return invalidResponse();
}

const text = z.string().max(512);
const endpointsPage = z.object({
  ResponseMetadata: z.object({ Error: z.unknown().optional() }).optional(),
  Result: z.object({
    TotalCount: count.max(10_000),
    Items: z
      .array(
        z.object({
          Id: text.min(1),
          Name: text.nullish(),
          Status: text.nullish(),
          ProjectName: text.nullish(),
          ModelReference: z
            .object({
              FoundationModel: z
                .object({ Name: text.nullish(), ModelVersion: text.nullish() })
                .nullish(),
              CustomModelId: text.nullish()
            })
            .nullish()
        })
      )
      .max(100)
  })
});
type Ark = Extract<Administration, { scope: 'inference-endpoints' }>;
type AccessKey = Extract<ModelProviderAdministrationRequest, { accessKeyId: string }>;
async function signature(secret: string, scope: string, message: string) {
  const { subtle } = globalThis.crypto;
  const encoder = new TextEncoder();
  let bytes = encoder.encode(secret);
  for (const value of [...scope.split('/'), message]) {
    const key = await subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
      'sign'
    ]);
    bytes = new Uint8Array(await subtle.sign('HMAC', key, encoder.encode(value)));
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function arkHeaders(codec: Ark, url: URL, body: string, request: AccessKey) {
  const { region, service } = codec.authentication;
  const dateTime = new Date(Date.now()).toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = dateTime.slice(0, 8);
  const contentHash = sha256Hex(body);
  const names = 'host;x-content-sha256;x-date';
  const headers =
    'host:' + url.host + '\nx-content-sha256:' + contentHash + '\nx-date:' + dateTime + '\n';
  const canonical = [
    codec.method,
    url.pathname,
    url.search.slice(1),
    headers,
    names,
    contentHash
  ].join('\n');
  const scope = [date, region, service, 'request'].join('/');
  const message = ['HMAC-SHA256', dateTime, scope, sha256Hex(canonical)].join('\n');
  return {
    'content-type': 'application/json',
    'x-content-sha256': contentHash,
    'x-date': dateTime,
    authorization:
      'HMAC-SHA256 Credential=' +
      request.accessKeyId +
      '/' +
      scope +
      ', SignedHeaders=' +
      names +
      ', Signature=' +
      (await signature(request.secretAccessKey, scope, message))
  };
}

async function readEndpoints(codec: Ark, request: AccessKey, read: Read) {
  const url = new URL(codec.administrationBaseUrl + codec.path);
  url.search = new URLSearchParams(codec.query).toString();
  url.searchParams.sort();
  const endpoints = new Map<string, Endpoint>();
  let total: number | undefined;
  for (let pageNumber = 1; pageNumber <= 100; pageNumber++) {
    const body = JSON.stringify({
      [codec.pagination.request]: pageNumber,
      [codec.pagination.size]: 100,
      ...(request.projectName && { ProjectName: request.projectName })
    });
    const page = endpointsPage.safeParse(
      await read(url.href, {
        method: codec.method,
        headers: await arkHeaders(codec, url, body, request),
        body
      })
    );
    if (!page.success || page.data.ResponseMetadata?.Error) return invalidResponse();
    const { Items, TotalCount } = page.data.Result;
    total ??= TotalCount;
    if (total !== TotalCount || endpoints.size + Items.length > total) return invalidResponse();
    for (const row of Items) {
      const model = row.ModelReference?.FoundationModel?.Name ?? row.ModelReference?.CustomModelId;
      const version = row.ModelReference?.FoundationModel?.ModelVersion;
      const entry: Endpoint = {
        id: row.Id,
        ...(row.Name && { name: row.Name }),
        ...(row.Status && { status: row.Status }),
        ...(row.ProjectName && { projectName: row.ProjectName }),
        ...(model && { model }),
        ...(version && { version })
      };
      if (
        endpoints.has(entry.id) ||
        Object.values(entry).some(
          (field: string) =>
            field.includes(request.secretAccessKey) || field.includes(request.accessKeyId)
        )
      )
        return invalidResponse();
      endpoints.set(entry.id, entry);
    }
    if (endpoints.size === total) return [...endpoints.values()];
    if (!Items.length) return invalidResponse();
  }
  return invalidResponse();
}

export async function readProviderAdministration(
  providerId: string,
  queryId: string,
  codec: Administration,
  request: ModelProviderAdministrationRequest,
  read: Read
): Promise<ModelProviderOrganizationUsage | ModelProviderEndpointDirectory> {
  const source = 'provider';
  if (codec.scope === 'organization' && 'adminKey' in request)
    return {
      source,
      providerId,
      queryId,
      scope: codec.scope,
      buckets: await readUsage(codec, request, read)
    };
  if (codec.scope === 'inference-endpoints' && 'accessKeyId' in request)
    return {
      source,
      providerId,
      queryId,
      scope: codec.scope,
      endpoints: await readEndpoints(codec, request, read)
    };
  throw new CatalogError('modelhub_invalid_request', 400, '请提供对应接口的管理凭据。');
}

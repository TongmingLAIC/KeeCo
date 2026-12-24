import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

// One reverse tunnel per instrumentation run. Only the ephemeral ticket goes to Android.
async function configuration() {
  const { KEECO_ACCEPTANCE_MODEL_KEY, KEECO_ACCEPTANCE_MODEL_URL, KEECO_ACCEPTANCE_MODEL_ID } =
    process.env;
  if (KEECO_ACCEPTANCE_MODEL_KEY)
    return {
      apiKey: KEECO_ACCEPTANCE_MODEL_KEY,
      baseUrl: KEECO_ACCEPTANCE_MODEL_URL,
      modelId: KEECO_ACCEPTANCE_MODEL_ID
    };
  if (process.stdin.isTTY) throw Error();
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    input += chunk;
    if (input.length > 16_384) throw Error();
  }
  return JSON.parse(input);
}

// No server-provided diagnostics or identifiers may escape this fixed vocabulary.
async function failureCode(response) {
  const fallback =
    response.status === 401
      ? 'model_unauthorized'
      : response.status === 403
        ? 'model_forbidden'
        : 'model_request_failed';
  try {
    let text = '';
    for await (const chunk of response.body) {
      text += Buffer.from(chunk).toString('utf8');
      if (text.length > 8192) return fallback;
    }
    const code = JSON.parse(text)?.error?.code;
    return [
      'invalid_api_key',
      'gateway_auth_invalid',
      'gateway_scope_denied',
      'model_not_authorized',
      'modelhub_unauthorized',
      'gateway_protocol_unavailable',
      'model_dispatch_unavailable'
    ].includes(code)
      ? code
      : fallback;
  } catch {
    return fallback;
  }
}

async function settings() {
  const { baseUrl, apiKey, modelId } = await configuration();
  const upstream = new URL(baseUrl);
  if (
    upstream.protocol !== 'https:' ||
    upstream.username ||
    upstream.password ||
    upstream.search ||
    upstream.hash ||
    !/^\/api\/llm\/v1\/?$/u.test(upstream.pathname) ||
    typeof apiKey !== 'string' ||
    !/^[!-~]{1,8192}$/u.test(apiKey) ||
    typeof modelId !== 'string' ||
    !modelId.trim() ||
    modelId.length > 256
  )
    throw Error();
  return { upstream, apiKey, modelId };
}

export async function preflight(signal) {
  const { upstream, apiKey, modelId } = await settings();
  upstream.pathname = '/api/llm/v1/models';
  const report = { ok: false };
  try {
    const response = await fetch(upstream, {
      headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)])
    });
    report.modelStatus = response.status;
    if (!response.ok) return { ...report, reason: await failureCode(response) };
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > 2_097_152) throw Error();
      chunks.push(chunk);
    }
    const { data } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!Array.isArray(data)) throw Error();
    report.modelListed = data.some((row) => row?.id === modelId);
    if (!report.modelListed) return { ...report, reason: 'model_not_listed' };
    return { ...report, ok: true };
  } catch {
    return {
      ...report,
      reason: report.modelStatus ? 'model_list_invalid' : 'model_transport_failed'
    };
  }
}

export async function startGateway() {
  const { upstream, apiKey, modelId } = await settings();
  upstream.pathname = '/api/llm/v1/chat/completions';
  const ticket = randomBytes(32).toString('hex');
  let issued = false,
    calls = 0;
  const stats = { modelRequests: 0, modelAccepted: 0 };
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, AbortSignal.timeout(12 * 60_000)]);
  const server = createServer({ requestTimeout: 15_000 }, async (req, res) => {
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    const refuse = (status = 403, code = 'relay_request_denied') => {
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'Content-Length': '0', 'X-KeeCo-Failure': code }).end();
    };
    try {
      if (req.headers.host !== '127.0.0.1' || lifetime.aborted) return refuse();
      if (!issued && req.method === 'GET' && req.url === '/native-config') {
        issued = true;
        const body = JSON.stringify({ ticket });
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length });
        return res.end(body);
      }
      if (
        !issued ||
        req.method !== 'POST' ||
        req.url !== '/v1/chat/completions' ||
        req.headers.authorization !== 'Bearer ' + ticket ||
        req.headers['content-type'] !== 'application/json' ||
        !(Number(req.headers['content-length']) <= 2_097_152) ||
        ++calls > 48
      )
        return refuse();
      let input = '';
      for await (const chunk of req.setEncoding('utf8')) input += chunk;
      const body = JSON.parse(input);
      if (
        body.model !== 'keeco-android-acceptance' ||
        !Array.isArray(body.messages) ||
        !input.includes('飞书') ||
        /private-(access|refresh|device|client)|USER-42/u.test(input)
      )
        return refuse();
      body.model = modelId;
      const cancelled = new AbortController();
      res.once('close', () => cancelled.abort());
      const signal = AbortSignal.any([cancelled.signal, lifetime, AbortSignal.timeout(150_000)]);
      stats.modelRequests++;
      const response = await fetch(upstream, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!response.ok || !response.body) {
        stats.modelStatus = response.status;
        stats.modelFailure = await failureCode(response);
        return refuse(response.status >= 400 ? response.status : 502, stats.modelFailure);
      }
      stats.modelAccepted++;
      res.writeHead(200, {
        'Content-Type': body.stream ? 'text/event-stream' : 'application/json'
      });
      await pipeline(response.body, res, { signal });
    } catch {
      if (stats.modelRequests > stats.modelAccepted && !stats.modelFailure)
        stats.modelFailure = 'model_transport_failed';
      refuse(502, 'relay_failed');
    }
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  lifetime.addEventListener('abort', () => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  server.on('error', () => stop.abort());
  return { port: server.address().port, stats, close: () => stop.abort() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const gateway = await startGateway();
    process.stdout.write(JSON.stringify({ port: gateway.port }) + '\n');
  } catch {
    process.exitCode = 1;
  }
}

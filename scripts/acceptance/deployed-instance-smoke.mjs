#!/usr/bin/env node
/**
 * Deployed-instance smoke check (read-only by default).
 *
 * Verifies a running KeeCo host against its real data root without assuming a
 * fresh, isolated database. It covers the invariants an operator needs after a
 * deployment: liveness/readiness, the auth-mode contract, anonymous rejection,
 * the loopback bootstrap gate, core read surfaces, static-serving traversal
 * defence and the request-body limit.
 *
 * `--deep` additionally exercises the real model path — model discovery for a
 * configured provider, and, with `--run`, one prompt submitted end to end to
 * prove the outbound transport (including any configured proxy) actually works.
 *
 * Everything is read-only unless `--deep`/`--run` is passed. `--run` leaves one
 * ordinary run row in the host's history; the operator's keys, model
 * configuration and other data are never overwritten.
 *
 * Usage:
 *   node scripts/acceptance/deployed-instance-smoke.mjs \
 *     --base-url http://127.0.0.1:9900 [--deep --provider-id <id>] [--run] [--json]
 */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    'base-url': { type: 'string', default: 'http://127.0.0.1:9900' },
    deep: { type: 'boolean', default: false },
    'provider-id': { type: 'string' },
    run: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false }
  }
});

const base = new URL(args['base-url']).origin;
const origin = base;
const httpModule = await import(base.startsWith('https:') ? 'node:https' : 'node:http');

let cookie = null;
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, ...(detail ? { detail } : {}) });
  if (!args.json)
    process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}\n`);
}

async function request(path, init = {}) {
  const headers = new Headers({ origin, ...(cookie ? { cookie } : {}) });
  for (const [key, value] of Object.entries(init.headers ?? {})) headers.set(key, value);
  const response = await fetch(new URL(path, base), { ...init, headers, redirect: 'manual' });
  for (const line of response.headers.getSetCookie?.() ?? []) {
    const match = /^([^=]+)=([^;]*)/.exec(line);
    if (match) cookie = `${match[1]}=${match[2]}`;
  }
  return response;
}

/** Send a path verbatim so `..` is not normalised away by the URL parser. */
function rawGet(path) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpModule.request(
      { host: url.hostname, port: url.port, path, method: 'GET', headers: { origin } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function check(name, fn) {
  try {
    record(name, true, await fn());
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error));
  }
}

await check('health/live', async () => {
  const response = await request('/health/live');
  assert.equal(response.status, 200, `status ${response.status}`);
  const body = await response.json();
  assert.equal(body.status, 'alive', JSON.stringify(body));
  return 'alive';
});

await check('health/ready', async () => {
  const response = await request('/health/ready');
  const body = await response.json();
  assert.equal(body.ready, true, JSON.stringify(body));
  return `${body.database}`;
});

await check('auth-mode', async () => {
  const response = await request('/api/public/v1/auth-mode');
  assert.equal(response.status, 200, `status ${response.status}`);
  const body = await response.json();
  assert.equal(body.mode, 'local-host', JSON.stringify(body));
  return body.mode;
});

await check('anonymous requests are rejected', async () => {
  for (const path of [
    '/api/v1/projects',
    '/api/self/v1/models',
    '/api/v1/model-providers?scope=own'
  ]) {
    const response = await fetch(new URL(path, base), { redirect: 'manual' });
    assert.equal(response.status, 401, `${path} -> ${response.status}`);
  }
  return '401 on all';
});

await check('bootstrap gate requires loopback origin and header', async () => {
  const noHeader = await fetch(new URL('/api/v1/auth/local-host', base), {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(noHeader.status, 403, `no-header -> ${noHeader.status}`);
  const badOrigin = await fetch(new URL('/api/v1/auth/local-host', base), {
    method: 'POST',
    headers: {
      origin: 'http://evil.example',
      'x-keeco-local-bootstrap': '1',
      'content-type': 'application/json'
    },
    body: '{}'
  });
  assert.equal(badOrigin.status, 403, `bad-origin -> ${badOrigin.status}`);
  return '403 as expected';
});

await check('owner bootstrap', async () => {
  const response = await request('/api/v1/auth/local-host', {
    method: 'POST',
    headers: { 'x-keeco-local-bootstrap': '1', 'content-type': 'application/json' },
    body: '{}'
  });
  assert.equal(response.status, 200, `status ${response.status}`);
  const body = await response.json();
  assert.equal(body.kind, 'local-owner', JSON.stringify(body));
  assert.ok(cookie, 'no session cookie was set');
  return body.ownerId;
});

await check('core read surfaces', async () => {
  for (const path of [
    '/api/v1/projects',
    '/api/self/v1/maas/providers',
    '/api/self/v1/models',
    '/api/v1/session-folders',
    '/api/v1/notifications'
  ]) {
    const response = await request(path);
    assert.equal(response.status, 200, `${path} -> ${response.status}`);
  }
  return 'all 200';
});

await check('static serving refuses traversal', async () => {
  for (const path of ['/../../../etc/passwd', '/assets/../../../../etc/passwd']) {
    const response = await rawGet(path);
    assert.ok(!response.body.includes('root:'), `leaked /etc/passwd at ${path}`);
    assert.equal(response.status, 404, `${path} -> ${response.status}`);
  }
  return 'no traversal';
});

await check('request body limit', async () => {
  const response = await fetch(new URL('/api/v1/auth/local-host', base), {
    method: 'POST',
    headers: { origin, 'x-keeco-local-bootstrap': '1', 'content-type': 'application/json' },
    body: 'a'.repeat(100_000)
  });
  assert.equal(response.status, 413, `status ${response.status}`);
  return '413';
});

if (args.deep) {
  assert.ok(args['provider-id'], '--deep requires --provider-id');
  await check('model discovery', async () => {
    const response = await request('/api/self/v1/maas/providers/discover-models', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: args['provider-id'] })
    });
    assert.equal(response.status, 200, `status ${response.status}`);
    const body = await response.json();
    assert.ok(Array.isArray(body.models), 'response has no models array');
    return `${body.models.length} models`;
  });
}

if (args.run) {
  await check('real model run', async () => {
    const submit = await request('/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotencyKey: `smoke-${Date.now().toString(36)}`,
        prompt: 'Reply with exactly the word: pong'
      })
    });
    assert.ok([200, 202].includes(submit.status), `submit -> ${submit.status}`);
    const { run } = await submit.json();
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const response = await request(`/api/v1/runs/${run.runId}`);
      const body = await response.json();
      const status = body.run?.status;
      if (['succeeded', 'failed', 'cancelled'].includes(status)) {
        assert.equal(status, 'succeeded', `run ${status}: ${body.run?.failure?.message ?? ''}`);
        return `output=${JSON.stringify(body.run.output)}`;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    throw new Error('run did not settle within 60s');
  });
}

const failed = results.filter((result) => !result.ok);
if (args.json)
  process.stdout.write(JSON.stringify({ base, ok: failed.length === 0, results }, null, 2) + '\n');
else
  process.stdout.write(
    `\n${results.length - failed.length}/${results.length} checks passed against ${base}\n`
  );
process.exitCode = failed.length === 0 ? 0 : 1;

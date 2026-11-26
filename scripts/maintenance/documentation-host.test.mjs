import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDocumentationHost } from './documentation-host.mjs';

async function freePort() {
  const server = createNetServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('documentation bridge validates live identity and fails closed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'docs-bridge-'));
  await writeFile(join(directory, 'index.html'), '<html>protected documentation</html>');
  let status = 200;
  let body = { id: 'synthetic-test-principal', status: 'active' };
  let calls = 0;
  const upstream = createServer((request, response) => {
    calls++;
    assert.equal(request.url, '/api/v1/me');
    assert.equal(request.headers.cookie, 'isolated=synthetic');
    response.writeHead(status, {
      'content-type': 'application/json',
      location: 'http://127.0.0.1:9'
    });
    response.end(JSON.stringify(body));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const app = await buildDocumentationHost({
    upstream: `http://127.0.0.1:${upstream.address().port}`,
    directory,
    release: 'test'
  });
  try {
    assert.equal((await app.inject('/docs')).statusCode, 401);
    assert.equal(calls, 0);
    const request = { url: '/docs', headers: { cookie: 'isolated=synthetic' } };
    assert.equal((await app.inject(request)).statusCode, 200);
    for (const code of [401, 403, 302, 500]) {
      status = code;
      assert.equal(
        (await app.inject(request)).statusCode,
        code === 401 || code === 403 ? code : 503
      );
    }
    status = 200;
    body = { ready: true };
    assert.equal((await app.inject(request)).statusCode, 503);
    body = { id: 'synthetic-test-principal', status: 'disabled' };
    assert.equal((await app.inject(request)).statusCode, 503);
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    assert.equal((await app.inject(request)).statusCode, 503);
  } finally {
    await app.close();
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('documentation bridge CLI starts without release-manifest.json and honors KEECO_RELEASE', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'docs-bridge-cli-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'dist', 'documentation'), { recursive: true });
  await writeFile(join(cwd, 'dist', 'documentation', 'index.html'), '<html>docs</html>');

  const upstream = createServer((request, response) => {
    if (request.url === '/health/ready') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ready: true }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    upstream.closeAllConnections();
    if (upstream.listening) await new Promise((resolve) => upstream.close(resolve));
  });

  const script = fileURLToPath(new URL('./documentation-host.mjs', import.meta.url));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  for (const [override, expected] of [
    [undefined, 'development'],
    ['keeco-0123456789ab', 'keeco-0123456789ab']
  ]) {
    const port = await freePort();
    const env = {
      ...process.env,
      KEECO_DOCS_HOST: '127.0.0.1',
      KEECO_DOCS_PORT: String(port)
    };
    delete env.KEECO_DOCS_DIR;
    if (override) env.KEECO_RELEASE = override;
    else delete env.KEECO_RELEASE;

    const child = spawn(process.execPath, [script, upstreamUrl], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const exited = once(child, 'exit');
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    let verified = false;
    try {
      const deadline = Date.now() + 10_000;
      let ready;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(
            `documentation-host exited early with ${child.exitCode}: ${stderr.trim()}`
          );
        }
        const response = await fetch(`http://127.0.0.1:${port}/health/ready`).catch(() => null);
        if (response?.status === 200) {
          ready = await response.json();
          break;
        }
        await setTimeout(50);
      }
      assert.deepEqual(ready, { ready: true, release: expected, surface: 'documentation' });
      verified = true;
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      const [code, signal] = await exited;
      if (verified) {
        assert.equal(code, 0, `expected clean exit on SIGTERM, got code=${code} signal=${signal}`);
        assert.equal(signal, null);
      }
    }
  }
});

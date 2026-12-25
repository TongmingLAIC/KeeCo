// Isolated real local-owner host for interactive homepage acceptance through the browser tool.
// No models, external credentials or simulated success responses. Remove faults.json to recover.
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const evidence = resolve(process.argv[2] || '.local/home-interface');
const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-home-interface-')));
await mkdir(evidence, { recursive: true });
let host;
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  try {
    await host?.close();
    await rm(root, { recursive: true, force: true });
    await writeFile(
      join(evidence, 'cleanup.json'),
      JSON.stringify({ cleaned: true, isolated: true, modelCalls: 0 })
    );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
try {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  const origin = `http://127.0.0.1:${port}`;
  const key = randomBytes(32);
  host = await startPersonalLocal(
    configSchema.parse({
      server: { host: '127.0.0.1', port },
      identity: {
        mode: 'local-default',
        localOrigin: origin,
        cookieName: `home_interface_${process.pid}`
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'home-interface-acceptance',
        state: async () => 'available',
        current: async () => ({ keyId: 'home-interface-acceptance', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  // Return a genuine HTTP failure at the isolated transport boundary, never replace model output.
  const handlers = host.app.server.listeners('request');
  host.app.server.removeAllListeners('request');
  host.app.server.on('request', async (req, res) => {
    let faults = [];
    try {
      faults = JSON.parse(await readFile(join(evidence, 'faults.json'), 'utf8'));
    } catch {
      /* No injected failure. */
    }
    const pathname = new URL(req.url, origin).pathname;
    if (
      req.method === 'GET' &&
      pathname === '/api/v1/session-attention' &&
      faults.includes(pathname)
    ) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'acceptance_transport_unavailable' }));
      return;
    }
    for (const handler of handlers) handler.call(host.app.server, req, res);
  });
  await writeFile(
    join(evidence, 'host.json'),
    JSON.stringify({ origin, root, pid: process.pid, isolated: true, modelCalls: 0 }, null, 2)
  );
  console.log(JSON.stringify({ origin, evidence, pid: process.pid }));
  process.once('SIGINT', () => void close().then(() => process.exit(process.exitCode ?? 0)));
  process.once('SIGTERM', () => void close().then(() => process.exit(process.exitCode ?? 0)));
} catch (error) {
  console.error(error);
  await close();
  process.exitCode = 1;
}

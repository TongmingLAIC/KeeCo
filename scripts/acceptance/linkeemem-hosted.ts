/** Exercise the actual packaged LinkeeMem, its MCP approval and the workspace API on disposable storage. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from '../../apps/api/src/local-entry.js';

const root = await mkdtemp(join(tmpdir(), 'keeco-hosted-memory-'));
const key = randomBytes(32);
const config = configSchema.parse({
  personal: { dataRoot: join(root, 'profile') },
  artifacts: { directory: join(root, 'objects') },
  identity: {
    mode: 'local-default',
    localOrigin: 'http://127.0.0.1',
    cookieName: 'isolated_hosted_memory'
  },
  logging: { level: 'silent' }
});
const start = () =>
  startPersonalLocal(config, {
    admissionRuns: true,
    userTerminalHome: root,
    localMcpListeners: async () => [],
    hostKey: {
      id: 'fixture',
      state: async () => 'available',
      current: async () => ({ keyId: 'fixture', key }),
      historical: async () => null,
      close: async () => {}
    }
  });
let host = await start();
try {
  async function connect() {
    const user = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-hosted-memory'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: 'isolated_hosted_memory=' + user.token
    };
    return async (url: string, payload?: object) => {
      const response = await host.app.inject(
        payload ? { url, method: 'POST', headers, payload } : { url, headers }
      );
      assert(
        response.statusCode >= 200 && response.statusCode < 300,
        url + ' ' + response.statusCode + ' ' + response.body
      );
      return response.json();
    };
  }
  let call = await connect();
  const api = '/api/v1/standard-plugins';
  const install = () => call(api + '/builtins/memory/install', { mode: 'server' });
  const registrations = () => call(api + '/mcp-registrations?integration=linkeemem');
  const { server } = await install();
  assert.equal(server.state, 'running');
  const [{ installationId: id, access, hostedMemory, availableToolCount }] = (await registrations())
    .connections;
  assert.equal(hostedMemory, true);
  assert.equal(id, server.libraryId);
  assert.deepEqual([...access.sections].sort(), [
    'experiences',
    'graph',
    'memories',
    'passages',
    'skills'
  ]);
  const content = api + '/mcp-registrations/' + id + '/library-content';
  const experience = api + '/mcp-registrations/' + id + '/experience';
  assert.equal((await call(content, { view: 'graph' })).nodes, 0);
  assert.equal((await call(content, { view: 'documents' })).items.length, 0);
  assert.equal((await call(experience, { action: 'list' })).items.length, 0);
  assert((await call(experience, { action: 'skills' })).items.length > 0);
  const { id: experienceId } = await call(experience, {
    action: 'create',
    idempotencyKey: 'isolated-workflow',
    experience: {
      title: 'Fixture',
      context: 'Isolated data',
      procedure: 'First inspect the service, then review its catalog.'
    }
  });
  await call(experience, { action: 'saveSkill', id: experienceId, name: 'fixture-workflow' });
  await call(api + '/builtins/memory/server/stop', {});
  assert.equal((await registrations()).connections.length, 0);
  assert.equal((await install()).server.libraryId, id);
  assert.equal((await call(experience, { action: 'detail', id: experienceId })).title, 'Fixture');
  await host.close();
  host = await start();
  call = await connect();
  const deadline = Date.now() + 60000;
  let restored = await call(api + '/builtins/memory/server');
  while (restored.state === 'starting' && Date.now() < deadline) {
    await delay(250);
    restored = await call(api + '/builtins/memory/server');
  }
  assert.equal(restored.libraryId, id, JSON.stringify(restored));
  assert.equal(
    (await call(experience, { action: 'skill', name: 'fixture-workflow' })).name,
    'fixture-workflow'
  );
  console.log(
    'Hosted LinkeeMem verified across start, stop and host restart (' +
      availableToolCount +
      ' tools)'
  );
} finally {
  await host.close();
  await rm(root, { recursive: true, force: true });
}

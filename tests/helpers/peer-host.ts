import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import { configSchema } from '@keeco/config';
import type { PeerConnectionsStatus, HostNetworkAddress } from '@keeco/contracts';
import {
  startPersonalLocal,
  type PersonalLocalOptions,
  type PersonalLocalRuntime
} from '../../apps/api/src/local-entry.js';
import { allocateLoopbackPort } from '../../apps/desktop/src/config-bootstrap.js';
export async function createIsolatedPeerHost(
  root: string,
  label: string,
  nativeAddress?: HostNetworkAddress,
  uiUpstream?: string
) {
  const directory = join(root, label);
  await mkdir(join(directory, 'project', 'shared'), { recursive: true });
  const key = randomBytes(32);
  const port = uiUpstream ? await allocateLoopbackPort() : undefined;
  const origin = port ? `http://127.0.0.1:${port}` : 'http://127.0.0.1';
  let runtime: PersonalLocalRuntime;
  let sessionLoopForTesting:
    Parameters<NonNullable<PersonalLocalOptions['onSessionLoopForTesting']>>[0] | undefined;
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: origin,
      cookieName: 'isolated_peer_tasks_' + label
    },
    personal: { dataRoot: join(directory, 'data') },
    artifacts: { directory: join(directory, 'attachments') },
    logging: { level: 'silent' },
    ...(port ? { server: { port } } : {}),
    ...(uiUpstream ? { dev: { ui: { upstream: uiUpstream } } } : {})
  });
  const options: PersonalLocalOptions = {
    admissionRuns: true,
    userTerminalHome: join(directory, 'home'),
    hostKey: {
      id: label,
      state: async () => 'available' as const,
      current: async () => ({ keyId: label, key }),
      historical: async () => null,
      close: async () => {},
      chooseProjectDirectory: async () => join(directory, 'project')
    },
    peerNetwork: {
      addresses: () => [
        nativeAddress ?? {
          interfaceName: 'isolated-loopback',
          address: '127.0.0.1',
          family: 'IPv4' as const,
          cidr: '127.0.0.1/8',
          internal: false,
          discoveryAvailable: true
        }
      ]
    },
    peerAdvertisement: { start: async () => ({ close: async () => {} }) },
    onSessionLoopForTesting: (loop) => {
      sessionLoopForTesting = loop;
    }
  };
  runtime = await startPersonalLocal(config, options);
  const boot = await runtime.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-peer-tasks'
  });
  const token = boot.token,
    accountId = boot.owner.ownerId;
  const headers = {
    host: new URL(origin).host,
    origin,
    cookie: `isolated_peer_tasks_${label}=${token}`
  };
  const post = (url: string, payload: object = {}) =>
    runtime.app.inject({ method: 'POST', url, payload, headers });
  const command = async <T>(action: string, payload: object = {}): Promise<T> => {
    const r = await post('/api/v1/connectors/devices/lan/' + action, payload);
    expect(r.statusCode, r.body).toBe(200);
    return r.json();
  };
  await command('configure', {
    label,
    interfaceName: nativeAddress?.interfaceName ?? 'isolated-loopback',
    address: nativeAddress?.address ?? '127.0.0.1',
    port: 0,
    enabled: true
  });
  const chosen = await post('/api/v1/projects/local-folder/choose');
  expect(chosen.statusCode, chosen.body).toBe(200);
  const created = await post('/api/v1/projects/local-folder/create', {
    name: label,
    selectionToken: chosen.json().selection.token,
    commandKey: 'project'
  });
  expect(created.statusCode, created.body).toBe(200);
  const h = {
    directory,
    owner: boot.owner,
    accountId,
    headers,
    token,
    projectId: created.json().project.id as string,
    command,
    post,
    get runtime() {
      return runtime;
    },
    get sessionLoopForTesting() {
      return sessionLoopForTesting;
    },
    get service() {
      return runtime.runtime.context.peerConnections.service;
    },
    status: () => command<PeerConnectionsStatus>('status'),
    async restart() {
      await runtime.close();
      runtime = await startPersonalLocal(config, options);
    },
    async close() {
      await runtime.close();
    }
  };
  return h;
}

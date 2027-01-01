import { createServer } from 'node:net';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  IsolatedStdioHost,
  probePlatformIsolation,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION
} from '@keeco/agent-runtime';
import { seatbeltStdioProfile } from '../packages/agent-runtime/src/execution/sandbox-policy.js';

it('rejects invalid internal ports without widening the default policy', () => {
  const base = { denyRead: [], readRoots: ['/tmp'], writeRoots: ['/tmp'] };
  expect(seatbeltStdioProfile(base)).not.toContain('(allow network-bind');
  expect(() => seatbeltStdioProfile({ ...base, loopbackListenPorts: [0] })).toThrow('TCP 端口');
  expect(() => seatbeltStdioProfile({ ...base, loopbackListenPorts: [65536] })).toThrow('TCP 端口');
});

it.skipIf(!probePlatformIsolation().osIsolation)(
  'permits only the selected internal service while denying other listeners, services and sibling files',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-opencode-network-')));
    const cwd = join(root, 'work');
    await mkdir(cwd);
    const marker = join(root, 'private.txt');
    await writeFile(marker, 'must-not-be-readable');
    const reserve = async () => {
      const socket = createServer((client) => client.end('private-service'));
      await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
      const address = socket.address();
      if (!address || typeof address === 'string') throw new Error('port unavailable');
      return { socket, port: address.port };
    };
    const approved = await reserve(),
      forbiddenBind = await reserve(),
      forbiddenConnect = await reserve();
    await new Promise<void>((resolve) => approved.socket.close(() => resolve()));
    await new Promise<void>((resolve) => forbiddenBind.socket.close(() => resolve()));
    const host = new IsolatedStdioHost();
    try {
      const child = await host.spawn({
        executable: process.execPath,
        args: [
          fileURLToPath(new URL('./fixtures/opencode-host/network.mjs', import.meta.url)),
          String(approved.port),
          String(forbiddenBind.port),
          String(forbiddenConnect.port),
          marker
        ],
        workspace: { root: cwd },
        principal: {
          tenantId: newEntityId(),
          workspaceId: newEntityId(),
          subject: newEntityId(),
          connectionId: newEntityId()
        },
        profile: {
          id: STDIO_PROFILE_ID,
          version: STDIO_PROFILE_VERSION,
          network: { egressHosts: ['https://example.com'] }
        },
        loopbackServicePorts: [approved.port],
        signal: AbortSignal.timeout(10_000)
      });
      const text = await new Promise<string>((resolve, reject) => {
        let text = '';
        const timer = setTimeout(() => reject(new Error('fixture timed out')), 5000);
        child.stdout.on('data', (chunk) => {
          text += String(chunk);
          if (text.includes('\n')) {
            clearTimeout(timer);
            resolve(text.trim());
          }
        });
      });
      expect(JSON.parse(text)).toMatchObject({
        anonymous: 401,
        authenticated: 200,
        unrelated: 'denied',
        bind: 'denied',
        read: 'denied',
        noProxy: `127.0.0.1:${approved.port},localhost:${approved.port},[::1]:${approved.port}`
      });
      expect(child.isolation.loopbackServicePorts).toEqual([approved.port]);
      expect((await child.close()).released).toBe(true);
    } finally {
      await host.close();
      await new Promise<void>((resolve) => forbiddenConnect.socket.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(!probePlatformIsolation().osIsolation)(
  'blocks project control files while permitting ordinary code and a separate runtime profile',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-isolation-')));
    const project = join(root, 'project'),
      profile = join(root, 'profile');
    await mkdir(project);
    await mkdir(profile);
    await mkdir(join(project, '.git'));
    await mkdir(join(project, 'nested'));
    await writeFile(join(project, '.git/config'), 'private');
    await writeFile(join(project, 'nested/.env.local'), 'private');
    const script = join(profile, 'probe.mjs');
    await writeFile(
      script,
      `import {readFileSync,writeFileSync} from 'node:fs';
const result={};for(const path of ['.git/config','nested/.env.local','nested/.npmrc','.ENV','code.ts']) {
 try {writeFileSync(path,'changed');result[path]='written';}catch {result[path]='denied';}
}for(const path of ['.git/config','nested/.env.local']) {try {readFileSync(path);result[path+':read']='read';}catch {result[path+':read']='denied';}}
writeFileSync(${JSON.stringify(join(profile, 'state'))},'own-profile');console.log(JSON.stringify(result));`
    );
    const host = new IsolatedStdioHost();
    try {
      const child = await host.spawn({
        executable: process.execPath,
        args: [script],
        workspace: { root: project, protectProject: true, extraWriteRoots: [profile] },
        principal: {
          tenantId: newEntityId(),
          workspaceId: newEntityId(),
          subject: newEntityId(),
          connectionId: newEntityId()
        },
        profile: { id: STDIO_PROFILE_ID, version: STDIO_PROFILE_VERSION, network: 'none' },
        signal: AbortSignal.timeout(10000)
      });
      let text = '';
      child.stdout.on('data', (chunk) => (text += chunk));
      expect((await child.wait()).code).toBe(0);
      expect(JSON.parse(text)).toEqual({
        '.git/config': 'denied',
        'nested/.env.local': 'denied',
        'nested/.npmrc': 'denied',
        '.ENV': 'denied',
        'code.ts': 'written',
        '.git/config:read': 'denied',
        'nested/.env.local:read': 'denied'
      });
      expect((await child.close()).released).toBe(true);
    } finally {
      await host.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

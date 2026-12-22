import { createServer, request } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import {
  IsolatedStdioHost,
  probePlatformIsolation,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION
} from '@keeco/agent-runtime';
import {
  seatbeltStdioProfile,
  writeStdioSeatbelt
} from '../packages/agent-runtime/src/execution/sandbox-policy.js';
it('does not grant IPC or other runtime images without explicit host configuration', () => {
  const base = { denyRead: [], readRoots: ['/tmp'], writeRoots: ['/tmp'] };
  expect(seatbeltStdioProfile(base)).not.toContain('unix-socket');
  expect(() => seatbeltStdioProfile({ ...base, privateSocketWriteRoot: 2 })).toThrow('socket root');
  expect(seatbeltStdioProfile({ ...base, privateSocketWriteRoot: 0 })).toContain(
    '(remote unix-socket (subpath (param "W0")))'
  );
  expect(seatbeltStdioProfile({ ...base, runtimeExecutables: ['/fixed/runtime'] })).toContain(
    '(literal (param "EXEC0"))'
  );
});
it('remaps privateSocketWriteRoot after writeRoots deduplication and rejects / or empty targets', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'keeco-seatbelt-policy-'));
  try {
    const shifted = writeStdioSeatbelt(scratch, {
      agentBin: '/usr/bin/env',
      denyRead: [],
      readRoots: ['/tmp/work'],
      writeRoots: ['/tmp/work', '/tmp/work', '/tmp/sock', '/tmp/other'],
      privateSocketWriteRoot: 2
    });
    const shiftedProfile = await readFile(shifted.profilePath, 'utf8');
    expect(shifted.argvPrefix).toContain('W1=/tmp/sock');
    expect(shifted.argvPrefix).toContain('W2=/tmp/other');
    expect(shiftedProfile).toContain('(remote unix-socket (subpath (param "W1")))');
    expect(shiftedProfile).not.toContain('(remote unix-socket (subpath (param "W2")))');

    const trailing = writeStdioSeatbelt(scratch, {
      agentBin: '/usr/bin/env',
      denyRead: [],
      readRoots: ['/tmp/work'],
      writeRoots: ['/tmp/work', '/tmp/work', '/tmp/sock'],
      privateSocketWriteRoot: 2
    });
    const trailingProfile = await readFile(trailing.profilePath, 'utf8');
    expect(trailing.argvPrefix).toContain('W1=/tmp/sock');
    expect(trailingProfile).toContain('(remote unix-socket (subpath (param "W1")))');

    const filteredPrefix = writeStdioSeatbelt(scratch, {
      agentBin: '/usr/bin/env',
      denyRead: [],
      readRoots: ['/tmp/work'],
      writeRoots: ['/', '', '/tmp/sock', '/tmp/other'],
      privateSocketWriteRoot: 2
    });
    const filteredProfile = await readFile(filteredPrefix.profilePath, 'utf8');
    expect(filteredPrefix.argvPrefix).toContain('W0=/tmp/sock');
    expect(filteredProfile).toContain('(remote unix-socket (subpath (param "W0")))');

    expect(() =>
      writeStdioSeatbelt(scratch, {
        agentBin: '/usr/bin/env',
        denyRead: [],
        readRoots: ['/tmp/work'],
        writeRoots: ['/', '/tmp/sock'],
        privateSocketWriteRoot: 0
      })
    ).toThrow('private socket root cannot be /');

    expect(() =>
      writeStdioSeatbelt(scratch, {
        agentBin: '/usr/bin/env',
        denyRead: [],
        readRoots: ['/tmp/work'],
        writeRoots: ['', '/tmp/sock'],
        privateSocketWriteRoot: 0
      })
    ).toThrow('private socket root must be a host write root');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
it.skipIf(!probePlatformIsolation().osIsolation)(
  'mediates model credentials, refuses other models/anonymous proxy callers and confines private IPC',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-relay-test-')));
    const cwd = join(root, 'workspace');
    await mkdir(cwd);
    const sibling = join(root, 'private');
    await writeFile(sibling, 'private');
    const calls: unknown[] = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      calls.push({
        authorization: req.headers.authorization,
        path: req.url,
        body: JSON.parse(body)
      });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"output":"ok"}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    const host = new IsolatedStdioHost();
    try {
      const child = await host.spawn({
        executable: process.execPath,
        args: [
          fileURLToPath(new URL('./fixtures/desktop-agent/relay.mjs', import.meta.url)),
          sibling
        ],
        workspace: { root: cwd },
        allowedEnv: { NODE_USE_ENV_PROXY: '1' },
        privateUnixSockets: true,
        modelRelay: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: 'upstream-key-for-test',
          model: 'allowed-model',
          allowedTools: ['Read']
        },
        profile: {
          id: STDIO_PROFILE_ID,
          version: STDIO_PROFILE_VERSION,
          network: { egressHosts: [`http://127.0.0.1:${address.port}`] }
        },
        principal: { tenantId: 'test', workspaceId: 'test', subject: 'test', connectionId: 'test' },
        signal: AbortSignal.timeout(10000)
      });
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        let text = '';
        const timer = setTimeout(() => reject(new Error('fixture timeout')), 7000);
        child.stdout.on('data', (part) => {
          text += String(part);
          if (text.includes('\n')) {
            clearTimeout(timer);
            resolve(JSON.parse(text.trim()));
          }
        });
      });
      expect(result).toMatchObject({
        invalid: { status: 403 },
        valid: { status: 200 },
        invalidTools: { status: 403 },
        sibling: 'denied',
        privateSocket: 'allowed',
        workspaceSocket: 'denied',
        leakedSecret: false
      });
      const unauthorized = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port: Number(result.proxyPort),
            path: 'http://keeco-model.invalid/v1/chat/completions',
            method: 'POST'
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on('error', reject);
        req.end('{"model":"allowed-model"}');
      });
      expect(unauthorized).toBe(403);
      expect(calls).toEqual([
        {
          authorization: 'Bearer upstream-key-for-test',
          path: '/v1/chat/completions',
          body: {
            model: 'allowed-model',
            messages: [],
            tools: [{ type: 'function', function: { name: 'Read' } }]
          }
        }
      ]);
      expect((await child.close()).released).toBe(true);
    } finally {
      await host.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
  15000
);

import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile, symlink, chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import {
  createStandardStdioHost,
  McpBoundaryError,
  type InstalledMcpArtifactPort
} from '@keeco/protocol-mcp';
import type { StandardResourceContext } from '@keeco/plugin-platform';
import { invocation } from './fixtures/mcp-host/helpers.js';

const cleanups: string[] = [];
afterEach(async () => {
  for (const path of cleanups.splice(0)) await rm(path, { recursive: true, force: true });
});
const hash = (value: Uint8Array) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-standard-stdio-'));
  cleanups.push(root);
  const bytes = Buffer.from(
    'process.stdout.end(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),env:process.env}))'
  );
  const context: StandardResourceContext = {
    actor: {
      tenantId: invocation.principal.tenantId,
      subjectId: invocation.principal.subjectId,
      subjectKind: 'user'
    },
    installationId: 'test-installation',
    packageId: 'test-package',
    revisionDigest: hash(bytes),
    controlVersion: 1,
    acquisitionKey: 'test-acquisition',
    component: {
      id: 'mcp:test',
      kind: 'mcp-server',
      name: 'test',
      assetPaths: ['script.cjs'],
      descriptor: { directories: [] }
    },
    assets: [
      {
        path: 'script.cjs',
        artifactId: 'test-artifact',
        digest: hash(bytes),
        sizeBytes: bytes.length
      }
    ]
  };
  const artifacts: InstalledMcpArtifactPort = {
    openReader: async () => {
      let done = false;
      return {
        record: {
          id: 'test-artifact',
          tenantId: context.actor.tenantId,
          status: 'available',
          digest: hash(bytes),
          sizeBytes: bytes.length
        },
        reader: {
          next: async () => {
            if (done) return { done: true, value: undefined };
            done = true;
            return { done: false, value: bytes };
          },
          close: async () => {}
        }
      };
    }
  };
  const options = {
    root: join(root, 'runtime'),
    artifacts,
    executables: { node: { entry: process.execPath } }
  };
  const host = createStandardStdioHost(options);
  const config = {
    type: 'stdio',
    command: 'node',
    args: ['${PLUGIN_ROOT}/script.cjs', '${PLUGIN_DATA}', '${UNKNOWN}'],
    env: { PUBLIC: '${PLUGIN_ROOT}/settings', SECRET: 'public-default' }
  };
  const signal = new AbortController().signal;
  const execute = async (
    current = host,
    declaration: Record<string, unknown> = config,
    resource = context
  ) => {
    const identity = await current.prepare(resource, declaration, signal);
    const child = await current.open({
      invocation,
      connection: {
        id: 'test-connection',
        revision: 'test-revision',
        installationId: resource.installationId,
        credentialRef: null,
        transport: { kind: 'stdio', ...identity }
      },
      environment: { SECRET: 'operator-secret' },
      signal
    });
    try {
      const chunks: Buffer[] = [];
      for await (const part of child.stdout) chunks.push(Buffer.from(part));
      return JSON.parse(Buffer.concat(chunks).toString()) as {
        cwd: string;
        args: string[];
        env: Record<string, string>;
      };
    } finally {
      await child.close();
    }
  };
  return { root, host, options, context, config, signal, execute };
}
it('expands portable variables once, seals the environment and preserves installation data through restart and upgrade', async () => {
  const f = await fixture();
  const first = await f.execute();
  expect(first.cwd).toBe(first.env.PLUGIN_ROOT);
  expect(first.args).toEqual([first.env.PLUGIN_DATA, '${UNKNOWN}']);
  expect(first.env.PUBLIC).toBe(`${first.env.PLUGIN_ROOT}/settings`);
  expect(first.env.SECRET).toBe('operator-secret');
  expect(first.env.HOME).toBeUndefined();
  await writeFile(join(first.env.PLUGIN_DATA!, 'state'), 'persistent');
  const restarted = await f.execute(createStandardStdioHost(f.options));
  expect(restarted.env.PLUGIN_DATA).toBe(first.env.PLUGIN_DATA);
  const upgraded = await f.execute(f.host, f.config, {
    ...f.context,
    packageId: 'next-package',
    revisionDigest: hash(Buffer.from('next'))
  });
  expect(upgraded.env.PLUGIN_ROOT).not.toBe(first.env.PLUGIN_ROOT);
  expect(await readFile(join(upgraded.env.PLUGIN_DATA!, 'state'), 'utf8')).toBe('persistent');
  const cwd = await f.execute(f.host, { ...f.config, cwd: '${PLUGIN_DATA}/cache' });
  expect(cwd.cwd).toBe(join(first.env.PLUGIN_DATA!, 'cache'));
});
it('rejects tampered package bytes before another child starts', async () => {
  const f = await fixture();
  const first = await f.execute();
  const path = join(first.env.PLUGIN_ROOT!, 'script.cjs');
  await chmod(path, 0o600);
  await writeFile(path, 'tampered');
  await expect(f.execute()).rejects.toMatchObject({ code: 'package_bytes_changed' });
});
it('rejects a data-directory symlink escape, unapproved executable, reserved environment and malformed inventory', async () => {
  const f = await fixture();
  const first = await f.execute();
  await symlink(f.root, join(first.env.PLUGIN_DATA!, 'escape'));
  await expect(
    f.execute(f.host, { ...f.config, cwd: '${PLUGIN_DATA}/escape' })
  ).rejects.toMatchObject({ code: 'package_path_denied' });
  await expect(
    f.host.prepare(f.context, { ...f.config, command: 'unapproved' }, f.signal)
  ).rejects.toMatchObject({ code: 'executable_not_approved' });
  await expect(
    f.host.prepare(f.context, { ...f.config, env: { PLUGIN_ROOT: '/tmp' } }, f.signal)
  ).rejects.toMatchObject({ code: 'invalid_mcp_artifact' });
  await expect(
    f.host.prepare(
      { ...f.context, assets: [{ ...f.context.assets[0]!, path: '../outside' }] },
      f.config,
      f.signal
    )
  ).rejects.toMatchObject({ code: 'package_path_denied' });
});
it('runs a package-relative executable after preparation, without assigning semantics to unknown placeholders', async () => {
  if (process.platform === 'win32') return;
  const f = await fixture();
  const bytes = Buffer.from(
    `#!${process.execPath}\nprocess.stdout.end(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),env:process.env}))`
  );
  const artifacts: InstalledMcpArtifactPort = {
    openReader: async () => {
      let done = false;
      return {
        record: {
          id: 'relative-artifact',
          tenantId: f.context.actor.tenantId,
          status: 'available',
          digest: hash(bytes),
          sizeBytes: bytes.length
        },
        reader: {
          next: async () => {
            if (done) return { done: true, value: undefined };
            done = true;
            return { done: false, value: bytes };
          },
          close: async () => {}
        }
      };
    }
  };
  const host = createStandardStdioHost({ ...f.options, root: join(f.root, 'relative'), artifacts });
  const context = {
    ...f.context,
    assets: [
      {
        path: 'bin/server',
        artifactId: 'relative-artifact',
        digest: hash(bytes),
        sizeBytes: bytes.length
      }
    ]
  };
  const result = await f.execute(
    host,
    { type: 'stdio', command: './bin/server', args: ['${PLUGIN_ROOT}', '${UNKNOWN}'] },
    context
  );
  expect(result.args).toEqual([result.env.PLUGIN_ROOT, '${UNKNOWN}']);
});

it('refuses inherited Object.prototype command names as McpBoundaryError instead of TypeError', async () => {
  const f = await fixture();
  for (const command of ['toString', 'constructor', 'valueOf']) {
    let observed: unknown;
    try {
      await f.host.prepare(f.context, { type: 'stdio', command }, f.signal);
    } catch (error) {
      observed = error;
    }
    expect(observed, command).toBeInstanceOf(McpBoundaryError);
    expect((observed as McpBoundaryError).code, command).toBe('executable_not_approved');
  }
});

it('rejects NaN, non-finite, and fractional asset.sizeBytes before opening any artifact reader', async () => {
  const f = await fixture();
  let readerOpened = 0;
  const host = createStandardStdioHost({
    ...f.options,
    root: join(f.root, 'bad-size'),
    artifacts: {
      openReader: async (...args) => {
        readerOpened += 1;
        return f.options.artifacts.openReader(...args);
      }
    }
  });
  for (const badSize of [Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
    let observed: unknown;
    try {
      await host.prepare(
        {
          ...f.context,
          assets: [{ ...f.context.assets[0]!, sizeBytes: badSize }]
        },
        f.config,
        f.signal
      );
    } catch (error) {
      observed = error;
    }
    expect(observed, String(badSize)).toBeInstanceOf(McpBoundaryError);
    expect((observed as McpBoundaryError).code, String(badSize)).toBe('package_resource_limit');
  }
  expect(readerOpened).toBe(0);
});

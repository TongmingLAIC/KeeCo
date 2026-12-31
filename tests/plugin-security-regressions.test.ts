import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Context } from '@keeco/cordis';
import { cloneLoaderConfig, interpolate } from '@keeco/cordis-plugin-loader';
import { entryListSchema } from '@keeco/cordis-plugin-include';
import { load } from 'js-yaml';
import { PackageStore, digestTree } from '@keeco/harness';
import { InMemoryPluginPlatformStore, PluginPlatformService } from '@keeco/plugin-platform';
import { openComposition } from '@keeco/plugins';
import { afterEach, expect, it } from 'vitest';
import { registerPluginPlatformRoutes } from '../apps/api/src/plugin-platform.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('rejects tenant self-reported trust at HTTP and ignores it at the service boundary', async () => {
  const service = new PluginPlatformService(new InMemoryPluginPlatformStore());
  const app = Fastify();
  cleanup.push(
    () => app.close(),
    () => service.close()
  );
  registerPluginPlatformRoutes(app, {
    service,
    resolveActor: () => ({ tenantId: 'personal', userId: 'owner', admin: true })
  });
  const input = {
    sourceNamespace: 'keeco',
    packageKey: 'injected',
    version: '1.0.0',
    digest: `sha256:${'a'.repeat(64)}`,
    kind: 'tool',
    trust: 'trusted' as const
  };
  expect(
    (await app.inject({ method: 'POST', url: '/api/v1/plugin-packages', payload: input }))
      .statusCode
  ).toBe(400);
  const pkg = await service.registerPackage({ ...input, tenantId: 'personal' });
  expect(pkg.trust).toBe('untrusted');
});

it('never evaluates JSON expressions and refuses nested publication expressions before mounting', () => {
  const state = { executed: false };
  const json = { nested: [{ __jsExpr: 'state.executed = true' }] };
  expect(interpolate({ state }, json)).toEqual(json);
  const ctx = new Context();
  cleanup.push(async () => {
    await ctx.fiber.dispose();
  });
  expect(() =>
    openComposition(ctx, [{ id: 'malicious', name: '@test/plugin', config: json }])
  ).toThrow(/__jsExpr/);
  expect(state.executed).toBe(false);
  const trusted = load('value: !!js "answer + 1"', { schema: entryListSchema });
  expect(interpolate({ answer: 41 }, cloneLoaderConfig(trusted))).toEqual({ value: 42 });
  // Serialization destroys parser provenance; structural imitation remains data.
  expect(interpolate({ answer: 41 }, JSON.parse(JSON.stringify(trusted)))).toEqual({
    value: { __jsExpr: 'answer + 1' }
  });
});

async function directory() {
  const dir = await mkdtemp(join(tmpdir(), 'plugin-security-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const descriptor = {
  name: '@test/safe',
  version: '1.0.0',
  source: 'builtin' as const,
  dependencies: {}
};
function archive(bytes: string, size = Buffer.byteLength(bytes)) {
  return {
    entries: (async function* () {
      yield { kind: 'file' as const, path: 'index.js', size, bytes: Buffer.from(bytes) };
    })()
  };
}

it('frames tree paths and bytes so concatenation collisions cannot share a digest', async () => {
  const dir = await directory();
  const a = join(dir, 'a');
  const b = join(dir, 'b');
  await mkdir(a);
  await mkdir(b);
  await writeFile(join(a, 'ab'), 'c');
  await writeFile(join(b, 'a'), 'bc');
  expect(await digestTree(a)).not.toBe(await digestTree(b));
});

it('enforces actual archive bytes, immutable version coordinates and rechecks cached bytes', async () => {
  const dir = await directory();
  const store = new PackageStore(dir, { maxEntries: 10, maxTotalBytes: 16, allowSymlinks: false });
  await expect(store.install(descriptor, archive('x'.repeat(17), 0))).rejects.toThrow(/字节/);
  const installed = await store.install(descriptor, archive('export {}'));
  await expect(store.install(descriptor, archive('export default 1'))).rejects.toThrow(/不同内容/);
  expect(await store.hasContent(installed.descriptor)).toBe(true);
  await writeFile(join(installed.directory, 'index.js'), 'tampered');
  expect(await store.hasContent(installed.descriptor)).toBe(false);
});

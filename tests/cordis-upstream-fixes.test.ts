import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, onTestFinished, vi } from 'vitest';
import { Context, FiberState } from '@keeco/cordis';
import { Group, Loader, type EntryOptions } from '@keeco/cordis-plugin-loader';
import { Include, applyEntryPatches, type PatchOptions } from '@keeco/cordis-plugin-include';
import { deferred } from './helpers/resource-deferred.js';

declare module '@keeco/cordis' {
  interface Context {
    upstreamProbe: number;
  }
  interface Events {
    'upstream/probe'(): void;
  }
}

function context() {
  const root = new Context();
  onTestFinished(() => root.fiber.dispose());
  return root;
}

it('requires a fresh injection across an explicit isolation boundary, even for the same key', async () => {
  const root = context();
  root.provide('upstreamProbe', 42);
  const reads: Array<() => number> = [];
  await root.inject(['upstreamProbe'], async (ctx) => {
    for (const scope of [
      ctx,
      ctx.isolate('upstreamProbe'),
      ctx.isolate('upstreamProbe', ctx[Context.isolate].upstreamProbe)
    ]) {
      await scope.plugin((child) => {
        reads.push(() => child.upstreamProbe);
      });
    }
  });
  expect(reads).toHaveLength(3);
  expect(reads[0]!()).toBe(42);
  for (const read of reads.slice(1)) expect(read).toThrow('未声明 inject');
});

it('closes a cancelled async effect generator and runs its finally block', async () => {
  const root = context();
  const started = deferred<void>(),
    resume = deferred<void>();
  let closed = false;
  const effect = root.effect(async function* () {
    try {
      yield () => {};
      started.resolve();
      await resume.promise;
      yield () => {};
    } finally {
      closed = true;
    }
  });
  await started.promise;
  const stopping = effect();
  resume.resolve();
  await Promise.all([stopping, effect]);
  expect(closed).toBe(true);
});

it('reports parallel dispatch and skips a listener removed before its turn', async () => {
  const root = context();
  const seen: string[] = [];
  root.on('internal/dispatch', (mode, name) => {
    if (name === 'upstream/probe') seen.push(mode);
  });
  root.on('upstream/probe', () => {
    stop();
  });
  const stop = root.on('upstream/probe', () => {
    seen.push('removed');
  });
  await root.parallel('upstream/probe');
  expect(seen).toEqual(['parallel']);
});

it.each([true, false])(
  'moves only providers that inherit the entry isolation (pinned = %s)',
  async (pinned) => {
    const root = context();
    const loader = (await root.plugin(Loader)).ctx.loader;
    loader.builtins.provider = (ctx: Context) => {
      const site = pinned ? ctx.isolate('upstreamProbe', ctx[Context.isolate].upstreamProbe) : ctx;
      site.provide('upstreamProbe', 7);
    };
    loader.builtins.consumer = { inject: ['upstreamProbe'], apply() {} };
    await loader.create({
      id: 'provider',
      name: 'cordis:provider',
      isolate: { upstreamProbe: '' }
    });
    await loader.create({
      id: 'consumer',
      name: 'cordis:consumer',
      isolate: { upstreamProbe: 'B' }
    });
    const key = (id: string) => loader.resolve(id).ctx[Context.isolate].upstreamProbe!;
    const original = key('provider'),
      destination = key('consumer');
    expect(original).not.toBe(root[Context.isolate].upstreamProbe);
    await loader.update('provider', { isolate: { upstreamProbe: 'B' } });
    await loader.await();
    expect(root.reflect.store[original]?.value).toBe(pinned ? 7 : undefined);
    expect(root.reflect.store[destination]?.value).toBe(pinned ? undefined : 7);
    expect(loader.resolve('consumer').fiber?.state).toBe(
      pinned ? FiberState.PENDING : FiberState.ACTIVE
    );
    await loader.create({ id: 'late', name: 'cordis:consumer', isolate: { upstreamProbe: '' } });
    await loader.await();
    expect(key('late')).toBe(original);
    expect(loader.resolve('late').fiber?.state).toBe(
      pinned ? FiberState.ACTIVE : FiberState.PENDING
    );
    await loader.remove('provider');
    await loader.await();
    expect(root.reflect.store[original]).toBeUndefined();
    expect(root.reflect.store[destination]).toBeUndefined();
  }
);

async function fileTree(entries: EntryOptions[], patches?: PatchOptions[]) {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-include-journal-'));
  const filename = join(directory, 'plugins.json');
  const root = new Context();
  onTestFinished(async () => {
    try {
      await root.fiber.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  await writeFile(filename, JSON.stringify(entries));
  const loader = (await root.plugin(Loader)).ctx.loader;
  loader.builtins.include = Include;
  loader.builtins.group = Group;
  loader.builtins.noop = () => {};
  await loader.create({
    id: 'file',
    name: 'cordis:include',
    config: { path: pathToFileURL(filename).href, patches }
  });
  await loader.await();
  return { loader, tree: loader.resolve('file').subtree as Include, filename };
}

const row = (id: string) => ({ id, name: 'cordis:noop' });

it('retains file-only edits and prefers the file on a conflicting key', async () => {
  const { tree, filename } = await fileTree([{ ...row('one'), config: 'base' }]);
  await writeFile(
    filename,
    JSON.stringify([{ ...row('one'), config: 'from file' }, row('external')])
  );
  await tree.update('one', { config: 'from runtime', disabled: true });
  await tree.create(row('runtime'));
  await tree.flush();
  const data: EntryOptions[] = JSON.parse(await readFile(filename, 'utf8'));
  expect(data.find((entry) => entry.id === 'one')).toEqual({
    ...row('one'),
    config: 'from file',
    disabled: true
  });
  expect(data.map((entry) => entry.id).sort()).toEqual(['external', 'one', 'runtime']);
  expect(Object.keys(tree.store).sort()).toEqual(['external', 'one', 'runtime']);
});

it('transfers nested group entries to their new tree and rejects collisions before changing ownership', async () => {
  const { tree, loader } = await fileTree([row('taken')]);
  await loader.create(row('taken'));
  await expect(loader.update('taken', {}, 'file')).rejects.toThrow('already exists');
  expect(loader.resolve('taken')).not.toBe(tree.resolve('taken'));
  await loader.create({ id: 'group', name: 'cordis:group', group: true, config: [row('child')] });
  await loader.await();
  const original = loader.resolve('child');
  await loader.update('group', {}, 'file');
  await tree.flush();
  await loader.await();
  expect(tree.resolve('child')).toBe(original);
  expect(loader.resolve('file:child')).toBe(original);
  expect(loader.store.child).toBeUndefined();
  expect(loader.store.group).toBeUndefined();
  await tree.update('child', { disabled: true });
  await tree.flush();
  expect(tree.resolve('child').options.disabled).toBe(true);
});

it('keeps pending runtime edits across an invalid external edit and retries them after repair', async () => {
  const { tree, filename } = await fileTree([row('base')]);
  await writeFile(filename, '[');
  await tree.create(row('runtime'));
  await expect(tree.flush()).rejects.toThrow();
  expect(await readFile(filename, 'utf8')).toBe('[');
  await writeFile(filename, JSON.stringify([row('base'), row('external')]));
  await tree.refresh();
  const data: EntryOptions[] = JSON.parse(await readFile(filename, 'utf8'));
  expect(data.map((entry) => entry.id).sort()).toEqual(['base', 'external', 'runtime']);
});

it('routes patch-owned updates back to the overlay while keeping the source file literal', async () => {
  const { tree, filename, loader } = await fileTree(
    [{ ...row('base'), config: 'file' }],
    [{ id: 'base', config: 'overlay' }]
  );
  await tree.update('base', { config: 'updated overlay' });
  await tree.flush();
  expect(tree.resolve('base').options.config).toBe('updated overlay');
  expect(loader.resolve('file').options.config.patches).toEqual([
    { id: 'base', config: 'updated overlay' }
  ]);
  expect(JSON.parse(await readFile(filename, 'utf8'))).toEqual([
    { ...row('base'), config: 'file' }
  ]);
});

it('keeps caller-owned patch data intact when assigning nested ids for a portable preview', () => {
  const child = { name: 'cordis:noop' };
  const result = applyEntryPatches(
    [{ id: 'group', name: 'cordis:group', group: true }],
    [{ id: 'group', config: [child] }],
    () => {}
  );
  expect(result[0]?.config[0].id).toBeTruthy();
  expect(child).toEqual({ name: 'cordis:noop' });
});

it('persists a manual removal made while the preceding write is in flight', async () => {
  const { tree, filename } = await fileTree([]);
  const started = deferred<void>(),
    release = deferred<void>();
  const writer = tree as unknown as { _writeText(text: string, expected?: string): Promise<void> };
  const write = writer._writeText.bind(tree);
  const pending = vi.spyOn(writer, '_writeText').mockImplementationOnce(async (text, expected) => {
    started.resolve();
    await release.promise;
    await write(text, expected);
  });
  try {
    tree.root.data.push(row('temporary'));
    tree.write();
    await started.promise;
    tree.root.data.pop();
    tree.write();
  } finally {
    release.resolve();
    pending.mockRestore();
  }
  await tree.flush();
  expect(JSON.parse(await readFile(filename, 'utf8'))).toEqual([]);
  expect(tree.store.temporary).toBeUndefined();
});

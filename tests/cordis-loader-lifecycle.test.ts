import { expect, it } from 'vitest';
import { Context, type Plugin } from '@keeco/cordis';
import { Loader } from '@keeco/cordis-plugin-loader';
import { deferred } from './helpers/resource-deferred.js';
import { Include } from '@keeco/cordis-plugin-include';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function fixture(load: () => Plugin | Promise<Plugin>) {
  const root = new Context();
  class TestLoader extends Loader {
    override import() {
      return load();
    }
  }
  const fiber = await root.plugin(TestLoader);
  return { root, loader: fiber.ctx.loader };
}

for (const action of ['remove', 'disable'] as const) {
  it(`cancels a pending import on ${action} and waits for it before confirming cleanup`, async () => {
    const entered = deferred<void>(),
      imported = deferred<Plugin>();
    let starts = 0;
    const { root, loader } = await fixture(() => {
      entered.resolve();
      return imported.promise;
    });
    try {
      const creating = loader.create({ id: 'pending', name: 'pending' });
      await entered.promise;
      let settled = false;
      const stopping = (
        action === 'remove'
          ? loader.remove('pending')
          : loader.update('pending', { disabled: true })
      ).then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      imported.resolve(() => {
        starts++;
      });
      await Promise.all([creating, stopping]);
      await loader.await();
      expect(starts).toBe(0);
      expect(
        action === 'remove' ? loader.store.pending : loader.resolve('pending').fiber
      ).toBeUndefined();
      if (action === 'disable') {
        await loader.update('pending', { disabled: false });
        await loader.await();
        expect(starts).toBe(1);
      }
    } finally {
      imported.resolve(() => {});
      await root.fiber.dispose();
    }
  });
}

it('joins a pending import during owner shutdown without activating it late', async () => {
  const entered = deferred<void>(),
    imported = deferred<Plugin>();
  let starts = 0;
  const { root, loader } = await fixture(() => {
    entered.resolve();
    return imported.promise;
  });
  const creating = loader.create({ id: 'pending', name: 'pending' });
  const created = creating.catch(() => {});
  await entered.promise;
  let settled = false;
  const closing = root.fiber.dispose().then(() => {
    settled = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  imported.resolve(() => {
    starts++;
  });
  await Promise.all([created, closing]);
  expect(starts).toBe(0);
});

it('propagates failed disable and refuses overlapping reactivation until release succeeds', async () => {
  let failing = true,
    starts = 0,
    live = 0;
  const { root, loader } = await fixture(() => (ctx) => {
    starts++;
    live++;
    ctx.effect(() => () => {
      if (failing) throw new Error('held resource');
      live--;
    });
  });
  try {
    await loader.create({ id: 'owned', name: 'owned' });
    await loader.await();
    await expect(loader.update('owned', { disabled: true })).rejects.toThrow('效果清理失败');
    await expect(loader.await()).rejects.toThrow('效果清理失败');
    await expect(loader.update('owned', { disabled: false })).rejects.toThrow('效果清理失败');
    expect({ starts, live }).toEqual({ starts: 1, live: 1 });
    failing = false;
    await loader.update('owned', { disabled: false });
    await loader.await();
    expect({ starts, live }).toEqual({ starts: 2, live: 1 });
  } finally {
    failing = false;
    await root.fiber.dispose();
  }
  expect(live).toBe(0);
});

it('retains failed group removals for retry and releases each resource only once', async () => {
  let failing = true,
    stops = 0;
  const { root, loader } = await fixture(() => (ctx) => {
    ctx.effect(() => () => {
      if (failing) throw new Error('held resource');
      stops++;
    });
  });
  try {
    await loader.root.update([{ id: 'owned', name: 'owned' }]);
    await loader.await();
    const original = loader.resolve('owned');
    await expect(loader.root.update([])).rejects.toThrow('group update failed');
    expect(loader.resolve('owned')).toBe(original);
    await expect(loader.await()).rejects.toThrow('效果清理失败');
    failing = false;
    await loader.root.update([]);
    await loader.await();
    expect(loader.store.owned).toBeUndefined();
    expect(stops).toBe(1);
  } finally {
    failing = false;
    await root.fiber.dispose();
  }
  expect(stops).toBe(1);
});

it('keeps a removing entry reachable until its asynchronous disposer completes', async () => {
  const entered = deferred<void>(),
    released = deferred<void>();
  const { root, loader } = await fixture(() => (ctx) => {
    ctx.effect(() => async () => {
      entered.resolve();
      await released.promise;
    });
  });
  try {
    await loader.create({ id: 'owned', name: 'owned' });
    await loader.await();
    let settled = false;
    const removing = loader.remove('owned').then(() => {
      settled = true;
    });
    await entered.promise;
    expect(settled).toBe(false);
    expect(loader.store.owned).toBeDefined();
    await expect(loader.update('owned', { disabled: false })).rejects.toThrow('being removed');
    released.resolve();
    await removing;
    await loader.await();
    expect(loader.store.owned).toBeUndefined();
  } finally {
    released.resolve();
    await root.fiber.dispose();
  }
});

it('retries a failed Include removal on unchanged desired configuration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-loader-recovery-'));
  const filename = join(directory, 'plugins.json');
  const root = new Context();
  let failing = true,
    live = 0;
  try {
    await writeFile(filename, JSON.stringify([{ id: 'owned', name: 'cordis:owned' }]));
    const loader = (await root.plugin(Loader)).ctx.loader;
    loader.builtins.include = Include;
    loader.builtins.owned = (ctx: Context) => {
      live++;
      ctx.effect(() => () => {
        if (failing) throw new Error('held resource');
        live--;
      });
    };
    await loader.create({
      id: 'file',
      name: 'cordis:include',
      config: { path: pathToFileURL(filename).href }
    });
    await loader.await();
    const include = loader.resolve('file').subtree as Include;
    expect(live).toBe(1);
    await writeFile(filename, '[]');
    await include.refresh();
    await expect(loader.await()).rejects.toThrow('效果清理失败');
    expect(live).toBe(1);
    failing = false;
    await include.refresh();
    await loader.await();
    expect(live).toBe(0);
    expect(include.store.owned).toBeUndefined();
  } finally {
    failing = false;
    await root.fiber.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

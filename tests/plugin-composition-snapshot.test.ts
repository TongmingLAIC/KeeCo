import { Context, Service } from '@keeco/cordis';
import { expect, it } from 'vitest';
import { runtimeManagementEntries } from '../packages/plugin-platform/src/composition/projection.js';
import { openComposition } from '../packages/plugins/src/composition/mount.js';

it('projects market availability from actual Loader Fiber state', async () => {
  const context = new Context();
  const composition = openComposition(context, [
    { id: 'available', name: '@test/available' },
    { id: 'not-mounted', name: '@test/not-mounted' }
  ]);
  expect(composition.snapshot()).toEqual([
    { id: 'available', name: '@test/available', registered: false, active: false },
    { id: 'not-mounted', name: '@test/not-mounted', registered: false, active: false }
  ]);
  const fiber = await composition.mount({ name: '@test/available', plugin: { apply() {} } });
  expect(composition.snapshot()[0]?.active).toBe(true);
  await fiber.dispose();
  expect(composition.snapshot()[0]?.active).toBe(false);
  await composition.dispose();
});

class ScopedProjectionProbe extends Service {
  available = true;
  constructor(ctx: Context) {
    super(ctx, 'scopedProjectionProbe');
  }
}
it('reads each Loader isolation realm and preserves declarations while disabled or closed', async () => {
  const composition = openComposition(new Context(), [
    { id: 'one', name: '@test/probe', isolate: { scopedProjectionProbe: true } },
    { id: 'two', name: '@test/probe', isolate: { scopedProjectionProbe: true } },
    { id: 'disabled', name: '@test/disabled', disabled: true }
  ]);
  const metadata = {
    key: 'test.one',
    version: '0.1.0',
    uiService: 'scopedProjectionProbe',
    management: { name: 'Probe', consequence: 'Closes the test service.', href: '/probe' }
  };
  const plugin = {
    apply(ctx: Context) {
      new ScopedProjectionProbe(ctx);
    }
  };
  try {
    await composition.mountAll([
      { id: 'one', name: '@test/probe', plugin, projection: metadata },
      { id: 'two', name: '@test/probe', plugin, projection: { ...metadata, key: 'test.two' } },
      { name: '@test/disabled', plugin, projection: { ...metadata, key: 'test.disabled' } }
    ]);
    const rows = composition.snapshot();
    expect(rows.map((row) => row.active)).toEqual([true, true, false]);
    expect(rows[0]?.runtime?.ui?.generation).not.toBe(rows[1]?.runtime?.ui?.generation);
    expect(rows[2]?.runtime?.ui).toEqual({ active: false, generation: null });
    metadata.management.name = 'Changed outside owner';
    rows[0]!.runtime!.management!.name = 'Changed returned snapshot';
    expect(runtimeManagementEntries(composition.snapshot()).map((row) => row.name)).toEqual([
      'Probe',
      'Probe',
      'Probe'
    ]);
    await composition.dispose();
    expect(composition.snapshot().every((row) => row.runtime?.ui?.active === false)).toBe(true);
  } finally {
    await composition.dispose();
  }
});
it('rejects colliding or invalid projections before any plugin in the batch activates', async () => {
  const composition = openComposition(new Context(), [
    { id: 'one', name: '@test/one' },
    { id: 'two', name: '@test/two' }
  ]);
  let starts = 0;
  const plugin = {
    apply() {
      starts++;
    }
  };
  const projection = { key: 'test.same', version: '0.1.0' };
  try {
    await expect(
      composition.mountAll([
        { name: '@test/one', plugin, projection },
        { name: '@test/two', plugin, projection }
      ])
    ).rejects.toThrow('Duplicate runtime plugin key');
    await expect(
      composition.mount({
        name: '@test/one',
        plugin,
        projection: {
          ...projection,
          management: { name: 'Unsafe', consequence: 'No effect', href: '//other-host' }
        }
      })
    ).rejects.toThrow('Invalid runtime plugin management projection');
    expect(starts).toBe(0);
    expect(composition.snapshot().every((row) => !row.runtime)).toBe(true);
    await composition.mount({ name: '@test/one', plugin, projection });
    expect(starts).toBe(1);
  } finally {
    await composition.dispose();
  }
});

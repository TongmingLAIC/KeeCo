import { expect, it, vi } from 'vitest';
import { filesNativeModelFixture } from './helpers/files-native-model.js';

// Actual native ledger/admission and original validator; no model is called in these protocol tests.
it.each(['original', 'adopted', 'both'] as const)(
  'rechecks current whiteboard source permission for cached %s images at original native model validation',
  async (mode) => {
    const f = await filesNativeModelFixture(
      mode,
      undefined,
      true,
      'image',
      false,
      undefined,
      undefined,
      true
    );
    try {
      await f.validate(f.owner, f.invocation);
      await f.whiteboardMode('deny');
      await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
      await f.whiteboardMode('allow');
      await f.validate(f.owner, f.invocation);
      await f.deny();
      await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
      await f.restoreFiles();
      await f.stop();
      await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  },
  120_000
);
it('retains whiteboard policy while the original native model validator awaits its last current Run read', async () => {
  const f = await filesNativeModelFixture(
    'original',
    undefined,
    true,
    'image',
    false,
    undefined,
    undefined,
    true
  );
  const original = f.store.getRunInput.bind(f.store);
  let reads = 0,
    release = () => {};
  const spy = vi.spyOn(f.store, 'getRunInput').mockImplementation(async (...args) => {
    reads++;
    return original(...args);
  });
  try {
    await f.validate(f.owner, f.invocation);
    expect(reads).toBeGreaterThan(0);
    const last = reads;
    reads = 0;
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    spy.mockImplementation(async (...args) => {
      const value = await original(...args);
      if (++reads === last) {
        arrived();
        await gate;
      }
      return value;
    });
    const validating = f.validate(f.owner, f.invocation).then(
      () => ({ allowed: true }),
      (error) => ({ error })
    );
    await reached;
    await f.whiteboardMode('deny');
    release();
    expect(await validating).toHaveProperty('error');
    spy.mockRestore();
    await f.whiteboardMode('allow');
    await f.validate(f.owner, f.invocation);
  } finally {
    release();
    spy.mockRestore();
    await f.cleanup();
  }
}, 120_000);
it('keeps ordinary admitted images independent from whiteboard permission', async () => {
  const f = await filesNativeModelFixture('original', undefined, true, 'image');
  try {
    await f.whiteboardMode('deny');
    await f.validate(f.owner, f.invocation);
  } finally {
    await f.cleanup();
  }
}, 120_000);

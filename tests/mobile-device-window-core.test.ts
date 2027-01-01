import { expect, it } from 'vitest';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { createTrustedEngineCore } from '../apps/mobile/host/trusted-engine-core.js';
import type { TrustedSettlement } from '../apps/mobile/src/trusted-abi.js';

const initialize = {
  facilities: {
    crypto: {
      getRandomValues: (bytes: Uint8Array) => webcrypto.getRandomValues(bytes),
      sha256Hex: (text: string) => createHash('sha256').update(text).digest('hex'),
      randomUrlSafeToken: () => randomBytes(32).toString('base64url')
    },
    sqlite: {
      path: 'isolated-inert',
      exclusive: true,
      execute() {
        throw new Error('unexpected storage');
      },
      executeScript() {
        throw new Error('unexpected storage');
      },
      close() {}
    },
    clock: { now: () => 1 }
  },
  settings: { sessionTtlMs: 60000, rememberMeTtlMs: 600000 }
};

it('restricts the background host to already-bound device operations and revalidates before reopening', async () => {
  const results: TrustedSettlement[] = [];
  const executed: string[] = [];
  let resumes = 0;
  let failResume = true;
  const engine = createTrustedEngineCore({
    host: {
      settle(_id: string, value: TrustedSettlement) {
        results.push(value);
      }
    },
    entries: new Map(
      [
        'owner.current',
        'device.execution.open',
        'device.execution.act',
        'device.execution.observe',
        'device.execution.close'
      ].map((entry) => [
        entry,
        async () => {
          executed.push(entry);
          return { result: 'done' };
        }
      ])
    ),
    hooks: {
      onInitialize: async () => {},
      onClose: async () => {},
      onDeviceWindow: async () => {},
      onResume: async () => {
        resumes++;
        if (failResume) throw new Error('identity_unavailable');
      }
    }
  });
  await engine.initialize(initialize);
  await engine.enterDeviceWindow();
  engine.invoke('owner.current', null, 'owner');
  engine.invoke('device.execution.open', {}, 'new-open');
  engine.invoke('device.execution.observe', {}, 'observe');
  await engine.drain();
  expect(executed).toEqual(['device.execution.observe']);
  expect(results.find((r) => r.callId === 'owner')).toMatchObject({
    ok: false,
    failure: { code: 'trusted_admission_suspended' }
  });
  await expect(engine.leaveDeviceWindow()).rejects.toThrow('identity_unavailable');
  engine.invoke('owner.current', null, 'owner-retry');
  await engine.drain();
  expect(executed).toEqual(['device.execution.observe']);
  failResume = false;
  await engine.leaveDeviceWindow();
  engine.invoke('owner.current', null, 'owner-ready');
  await engine.drain();
  expect(executed).toEqual(['device.execution.observe', 'owner.current']);
  expect(resumes).toBe(2);
  await engine.close();
});

it('full suspension still refuses device operations and cannot be reopened by a late window resume', async () => {
  const results: TrustedSettlement[] = [];
  const engine = createTrustedEngineCore({
    host: {
      settle(_id: string, value: TrustedSettlement) {
        results.push(value);
      }
    },
    entries: new Map([['device.execution.act', async () => ({ ok: true })]]),
    hooks: {
      onInitialize: async () => {},
      onClose: async () => {},
      onResume: async () => {},
      onDeviceWindow: async () => {}
    }
  });
  await engine.initialize(initialize);
  await engine.enterDeviceWindow();
  await engine.suspend();
  expect(() => engine.leaveDeviceWindow()).toThrow('设备窗口无法恢复');
  engine.invoke('device.execution.act', {}, 'stopped');
  await engine.drain();
  expect(results[0]).toMatchObject({ ok: false });
  await engine.close();
});

import { expect, it } from 'vitest';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { createTrustedEngineCore } from '../apps/mobile/host/trusted-engine-core.js';
import { createTrustedResultTransfers } from '../apps/mobile/host/trusted-result-transfers.js';
import {
  MOBILE_RESULT_TTL_MS,
  receiveMobileTransferredResult,
  mobileResultTransferSchema
} from '@keeco/contracts/mobile-transfer';
import {
  validateTrustedSettlement,
  type TrustedSettlement
} from '../apps/mobile/src/trusted-abi.js';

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
  settings: { sessionTtlMs: 60_000, rememberMeTtlMs: 600_000 }
};

it.each(['session.items', 'plugin.packages.list', 'plugin.installations.list'])(
  'delivers a large %s result without reexecuting its handler',
  async (source) => {
    let executions = 0;
    const rows = () =>
      Array.from({ length: 1500 }, (_, i) => ({ packageId: String(i), digest: 'a'.repeat(64) }));
    const value =
      source === 'plugin.packages.list'
        ? { packages: rows() }
        : source === 'plugin.installations.list'
          ? rows().map((revision) => ({ revision }))
          : { items: [{ text: '会议记录'.repeat(100_000) }], through: 12 };
    const payload = source === 'session.items' ? {} : null;
    const transfers = createTrustedResultTransfers({
      now: () => 1234.5,
      authorize: async (entry) => (entry === source ? async () => undefined : null)
    });
    const settlements: TrustedSettlement[] = [];
    const engine = createTrustedEngineCore({
      host: {
        settle(_id: string, envelope: TrustedSettlement) {
          expect(validateTrustedSettlement(envelope).ok).toBe(true);
          settlements.push(envelope);
        }
      },
      entries: new Map([
        ...transfers.entries,
        [
          source,
          async () => {
            executions++;
            return value;
          }
        ] as const
      ]),
      resultTransport: transfers.transport,
      hooks: {
        onInitialize: async () => undefined,
        onResume: async () => undefined,
        onClose: async () => transfers.dispose()
      }
    });
    await engine.initialize(initialize);
    let call = 0;
    const invoke = async (entry: string, payload: unknown) => {
      const id = `call-${++call}`;
      engine.invoke(entry, payload, id);
      await engine.drain();
      const result = settlements.find((envelope) => envelope.callId === id)!;
      if (!result.ok) throw new Error(result.failure.detail);
      return result.result;
    };
    const descriptor = await invoke(source, payload);
    expect(mobileResultTransferSchema.parse(descriptor).expiresAt).toBe(
      1234 + MOBILE_RESULT_TTL_MS
    );
    expect(
      await receiveMobileTransferredResult(descriptor, {
        expectedEntry: source,
        read: (payload) => invoke('result.read', payload),
        release: (payload) => invoke('result.release', payload)
      })
    ).toEqual(value);
    expect(executions).toBe(1);
    expect(transfers.usage()).toEqual({ active: 0, bytes: 0, pending: 0 });
    const second = mobileResultTransferSchema.parse(await invoke(source, payload));
    expect(engine.cancel(second.sourceCallId)).toBe('already_settled');
    expect(transfers.usage().active).toBe(0);
    await expect(
      invoke('result.read', {
        transferId: second.transferId,
        sourceCallId: second.sourceCallId,
        offset: 0
      })
    ).rejects.toThrow('result_transfer_missing');
    await engine.close();
  }
);

it('leaves unrelated business discriminator fields untouched', async () => {
  const value = { kind: 'keeco.result-transfer', documentTitle: 'literal user data' };
  const read = async () => {
    throw new Error('unexpected read');
  };
  expect(
    await receiveMobileTransferredResult(value, {
      expectedEntry: 'office.inspect',
      read,
      release: read
    })
  ).toBe(value);
});

it('preserves the original bounded owner refusal when transfer preauthorization fails', async () => {
  const transfers = createTrustedResultTransfers({
    authorize: async () => {
      throw new Error('scope revoked');
    }
  });
  try {
    await transfers.transport.begin('session.items', {}, 'refused');
    const refusal = { ok: false, status: 403, code: 'permission_denied' };
    expect(await transfers.transport.prepare('refused', refusal)).toBe(refusal);
    await transfers.transport.begin('session.items', {}, 'large');
    await expect(
      transfers.transport.prepare('large', { text: '会'.repeat(100000) })
    ).rejects.toThrow('result_transfer_not_authorized');
  } finally {
    transfers.dispose();
  }
});

it('queues before executing large reads and retains a cancelled execution slot until work really settles', async () => {
  const releases: Array<() => void> = [];
  let started = 0;
  let authorized = 0;
  const settlements: TrustedSettlement[] = [];
  const transfers = createTrustedResultTransfers({
    authorize: async () => {
      authorized++;
      return async () => undefined;
    }
  });
  const engine = createTrustedEngineCore({
    host: {
      settle(_id: string, envelope: TrustedSettlement) {
        settlements.push(envelope);
      }
    },
    entries: new Map([
      [
        'session.items',
        async () => {
          started++;
          await new Promise<void>((resolve) => releases.push(resolve));
          return { text: '会'.repeat(100000) };
        }
      ]
    ]),
    resultTransport: transfers.transport,
    hooks: {
      onInitialize: async () => undefined,
      onResume: async () => undefined,
      onClose: async () => transfers.dispose()
    }
  });
  await engine.initialize(initialize);
  for (let index = 1; index <= 4; index++) engine.invoke('session.items', {}, `queued-${index}`);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  await tick();
  expect(started).toBe(2);
  expect(authorized).toBe(2);
  expect(transfers.readConcurrency()).toEqual({ executing: 2, waiting: 2 });
  engine.cancel('queued-1');
  engine.cancel('queued-4');
  await tick();
  expect(started).toBe(2);
  releases[0]!();
  await tick();
  expect(started).toBe(3);
  expect(authorized).toBe(3);
  releases[1]!();
  releases[2]!();
  await engine.drain();
  expect(
    settlements.filter((value) => !value.ok && value.failure.code === 'trusted_cancelled')
  ).toHaveLength(2);
  expect(transfers.readConcurrency()).toEqual({ executing: 0, waiting: 0 });
  await engine.close();
  expect(transfers.usage().bytes).toBe(0);
});

it('suspends and closes with cached results plus queued reads without waiting for cache expiry', async () => {
  const transfers = createTrustedResultTransfers({ authorize: async () => async () => undefined });
  const engine = createTrustedEngineCore({
    host: { settle() {} },
    resultTransport: transfers.transport,
    entries: new Map([['session.items', async () => ({ text: '会'.repeat(100000) })]]),
    hooks: {
      onInitialize: async () => undefined,
      onResume: async () => undefined,
      onClose: async () => transfers.dispose()
    }
  });
  await engine.initialize(initialize);
  const fill = async (prefix: string) => {
    engine.invoke('session.items', {}, `${prefix}-1`);
    await engine.drain();
    engine.invoke('session.items', {}, `${prefix}-2`);
    await engine.drain();
    engine.invoke('session.items', {}, `${prefix}-queued`);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transfers.readConcurrency()).toEqual({ executing: 0, waiting: 1 });
  };
  await fill('suspend');
  await engine.suspend();
  expect(transfers.usage()).toEqual({ active: 0, bytes: 0, pending: 0 });
  expect(transfers.readConcurrency()).toEqual({ executing: 0, waiting: 0 });
  await engine.resume();
  await fill('close');
  await engine.close();
  expect(transfers.usage()).toEqual({ active: 0, bytes: 0, pending: 0 });
}, 2000);

it('reserves native pending-call capacity for releasing cached reads under a queue burst', async () => {
  const transfers = createTrustedResultTransfers({ authorize: async () => async () => undefined });
  const settlements: TrustedSettlement[] = [];
  const engine = createTrustedEngineCore({
    host: {
      settle(_id: string, envelope: TrustedSettlement) {
        settlements.push(envelope);
      }
    },
    resultTransport: transfers.transport,
    entries: new Map([
      ...transfers.entries,
      ['session.items', async () => ({ text: '会'.repeat(100000) })] as const
    ]),
    hooks: {
      onInitialize: async () => undefined,
      onResume: async () => undefined,
      onClose: async () => transfers.dispose()
    }
  });
  await engine.initialize(initialize);
  engine.invoke('session.items', {}, 'held-1');
  await engine.drain();
  engine.invoke('session.items', {}, 'held-2');
  await engine.drain();
  for (let index = 0; index < 40; index++) engine.invoke('session.items', {}, `burst-${index}`);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(transfers.readConcurrency().waiting).toBe(32);
  expect(
    settlements.filter((value) => !value.ok && value.failure.code === 'trusted_call_overflow')
  ).toHaveLength(8);
  const first = settlements.find((value) => value.callId === 'held-1')!;
  if (!first.ok) throw new Error('first read unexpectedly failed');
  const descriptor = mobileResultTransferSchema.parse(first.result);
  engine.invoke(
    'result.release',
    { transferId: descriptor.transferId, sourceCallId: descriptor.sourceCallId },
    'release-under-load'
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settlements.find((value) => value.callId === 'release-under-load')).toMatchObject({
    ok: true,
    result: { released: true }
  });
  await engine.close();
  expect(transfers.readConcurrency()).toEqual({ executing: 0, waiting: 0 });
}, 2000);

import { expect, it } from 'vitest';
import { readCatalogOnce } from '../apps/api/src/catalog-read-once.js';

it('reads the catalog once per composition even when many entries resolve', async () => {
  let calls = 0;
  const read = readCatalogOnce(async (actor: { tenantId: string }) => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return [`catalog-for-${actor.tenantId}`];
  });
  const actor = { tenantId: 't1', userId: 'u1' };
  // Three entries of the same composition: three awaits, one projection.
  const [first, second, third] = await Promise.all([read(actor), read(actor), read(actor)]);
  expect(calls).toBe(1);
  expect(first).toEqual(['catalog-for-t1']);
  expect(second).toBe(first);
  expect(third).toBe(first);
});

it('re-reads on the next composition because the memo does not outlive it', async () => {
  let calls = 0;
  const raw = async () => {
    calls += 1;
    return ['documents'];
  };
  // Each composition load builds its own memo over the raw catalog reader,
  // mirroring loadSessionComposition creating readCatalogOnce per run.
  const firstComposition = readCatalogOnce(raw);
  const secondComposition = readCatalogOnce(raw);
  const actor = { tenantId: 't1', userId: 'u1' };
  await firstComposition(actor);
  await firstComposition(actor);
  await secondComposition(actor);
  expect(calls).toBe(2);
});

it('propagates a failed projection to every entry instead of retrying inside one run', async () => {
  let calls = 0;
  const read = readCatalogOnce(async () => {
    calls += 1;
    throw new Error('catalog down');
  });
  const actor = { tenantId: 't1', userId: 'u1' };
  await expect(read(actor)).rejects.toThrow('catalog down');
  await expect(read(actor)).rejects.toThrow('catalog down');
  expect(calls).toBe(1);
});

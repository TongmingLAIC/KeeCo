import { createHash, webcrypto } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import type { HumanDecisions } from '@keeco/plugin-platform/portable';
import type { sqliteEngine } from '@keeco/storage/driver';
import { trustedAliases } from '../apps/mobile/scripts/trusted-aliases.mjs';

it('loads the same human decision and approval owners without Node or a runtime host', async () => {
  const bundle = await build({
    stdin: {
      contents: `export { HumanDecisions, SqlRunToolApprovalPort } from '@keeco/plugin-platform/portable';
        export { sqliteEngine } from '@keeco/storage/driver';
        export { decisionRequestDigest } from '@keeco/harness/portable';`,
      resolveDir: resolve('.')
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    globalName: 'DecisionOwners',
    metafile: true,
    alias: {
      ...trustedAliases(resolve('.')),
      '@keeco/harness': resolve('packages/harness/src/portable.ts'),
      '@keeco/harness/portable': resolve('packages/harness/src/portable.ts')
    }
  });
  expect(
    Object.keys(bundle.metafile!.inputs).filter((path) =>
      /(?:^node:|packages\/cordis\/|node_modules\/pg\/)/u.test(path)
    )
  ).toEqual([]);
  const owners = runInNewContext(`${bundle.outputFiles[0]!.text}; DecisionOwners`, {
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout
  }) as {
    HumanDecisions: typeof HumanDecisions;
    sqliteEngine: typeof sqliteEngine;
    decisionRequestDigest(request: unknown, binding: unknown): string;
  };
  // Historical Node SHA-256 identity must remain byte-identical after the extraction.
  const request = {
    candidates: ['complete', 'continue'],
    occurrence: 'boundary',
    point: 'agent.turn.complete',
    state: { summary: '稳定性', nested: [1, true] },
    step: 1,
    turn: 1
  };
  const binding = {
    point: { choices: ['complete', 'continue'], id: 'agent.turn.complete', version: '1' },
    policy: {
      maxContinuations: 2,
      mode: 'enforce',
      provider: { id: 'human', version: '1' },
      timeoutMs: 5000,
      version: '1'
    }
  };
  const canonical = (value: unknown): string =>
    Array.isArray(value)
      ? `[${value.map(canonical).join(',')}]`
      : value && typeof value === 'object'
        ? `{${Object.keys(value)
            .sort()
            .map(
              (key) =>
                `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`
            )
            .join(',')}}`
        : JSON.stringify(value);
  expect(owners.decisionRequestDigest(request, binding)).toBe(
    createHash('sha256').update(canonical({ request, binding })).digest('hex')
  );
  const root = await mkdtemp(join(tmpdir(), 'keeco-portable-decisions-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite3'));
  try {
    const owner = await ensureTestLocalOwner(db);
    const decisions = new owners.HumanDecisions(
      owners.sqliteEngine(db),
      { getRun: async () => null },
      undefined,
      'local-owner',
      db
    );
    await decisions.initialize();
    expect(await decisions.readAccountPreferences(owner)).toEqual({
      completion: 'automatic',
      recovery: 'automatic',
      revision: 0
    });
    expect(decisions.provider.kind).toBe('human');
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

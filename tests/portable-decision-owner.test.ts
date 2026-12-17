import { createHash, webcrypto } from 'node:crypto';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { trustedAliases } from '../apps/mobile/scripts/trusted-aliases.mjs';

it('loads tool approvals and verifies decision digests without Node or a runtime host', async () => {
  const bundle = await build({
    stdin: {
      contents: `export { SqlRunToolApprovalPort } from '@keeco/plugin-platform/portable';
        export { decisionRequestDigest, TOOL_EXECUTION_DECISION } from '@keeco/harness/portable';`,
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
    SqlRunToolApprovalPort: unknown;
    TOOL_EXECUTION_DECISION: string;
    decisionRequestDigest(request: unknown, binding: unknown): string;
  };
  expect(owners.SqlRunToolApprovalPort).toBeTypeOf('function');
  const candidates = ['allow', 'ask', 'deny'];
  const request = {
    candidates,
    occurrence: 'tool:call:1:authority',
    point: owners.TOOL_EXECUTION_DECISION,
    state: { facts: { task: '查看文件', tool: 'workspace.files.glob' } },
    step: 1,
    turn: 1
  };
  const binding = {
    point: { choices: candidates, id: request.point, version: '1' },
    policy: {
      mode: 'enforce',
      provider: { id: 'keeco.session-tool-review', version: '1' },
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
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { createSkillEvaluationComposition } from '../packages/execution-plane/src/skill-evaluation.js';
import { prepareCapabilities } from '../scripts/plugin-capabilities.mjs';

it('rejects unknown suites at config parsing and validates configured suites before mounting', () => {
  const schema = configSchema.shape.evaluation;
  expect(schema.safeParse({ skillsbench: {}, typo: {} }).success).toBe(false);
  const mount = (config: unknown) =>
    createSkillEvaluationComposition({} as never, schema.parse(config));
  expect(mount({}).registrations.map(({ name }) => name)).toEqual([
    '@keeco/evaluation/registry',
    '@keeco/evaluation'
  ]);
  expect(() => mount({ skillsbench: {} })).toThrow();
  const suite = {
    sourceDirectory: tmpdir(),
    sourceCommit: '1'.repeat(40),
    benchflowDirectory: tmpdir(),
    benchflowCommit: '2'.repeat(40),
    python: process.execPath,
    evidenceDirectory: tmpdir(),
    profiles: []
  };
  expect(mount({ skillsbench: suite }).registrations.at(-1)?.name).toBe('@keeco/bench-skillsbench');
});

it('generates the same evaluation keys for configuration and registration without loading plugins', () => {
  const root = mkdtempSync(join(tmpdir(), 'keeco-evaluation-'));
  function add(path: string) {
    const file = join(root, 'packages/plugins/src', path, 'evaluation.benchmark.ts');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "throw new Error('must not execute');");
    return file;
  }
  try {
    add('composition/slots');
    const first = add('modules/first/sample/contributions');
    prepareCapabilities(root);
    const keys = () =>
      readFileSync(join(root, 'packages/config/src/evaluation-keys.generated.ts'), 'utf8');
    const bindings = () =>
      readFileSync(
        join(root, 'packages/plugins/src/composition/bindings/evaluation.benchmark.ts'),
        'utf8'
      );
    expect(keys()).toContain("['sample']");
    expect(bindings()).toContain("key: 'sample'");
    const duplicate = add('modules/second/sample/contributions');
    expect(() => prepareCapabilities(root)).toThrow('duplicate evaluation key');
    rmSync(first);
    rmSync(duplicate);
    expect(() => prepareCapabilities(root, { check: true })).toThrow('Stale generated file');
    expect(keys()).toContain("['sample']");
    prepareCapabilities(root);
    expect(keys()).toContain('[] as const');
    expect(bindings()).toContain('export default []');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { suiteInputSchema } from '../packages/skills/src/optimization/types.js';
const root = new URL('../docs/evaluations/deepresearch-v1/', import.meta.url);
const sources = JSON.parse(readFileSync(new URL('sources.json', root), 'utf8')) as {
  id: string;
  url: string;
  partition: string;
  verdict: string;
}[];
for (const role of ['evidence', 'planning', 'synthesis', 'agent']) {
  it(`${role}: freezes source-separated cases and checks mutually exclusive evidence judgments`, () => {
    const suite = suiteInputSchema.parse(
      JSON.parse(readFileSync(new URL(`${role}.json`, root), 'utf8'))
    );
    const train = suite.cases.filter((c) => c.partition === 'train');
    const hidden = suite.cases.filter((c) => c.partition === 'holdout');
    expect(train).toHaveLength(8);
    expect(hidden).toHaveLength(8);
    const urls = (cases: typeof suite.cases) =>
      cases.map((c) => sources.find((s) => s.id === c.id)!.url);
    expect(new Set(urls(suite.cases)).size).toBe(16);
    expect(urls(train).filter((url) => urls(hidden).includes(url))).toEqual([]);
    for (const item of suite.cases) {
      const source = sources.find((s) => s.id === item.id)!;
      expect(source.partition).toBe(item.partition);
      expect(item.prompt).toContain(source.url);
      expect(item.checks).toContainEqual({ kind: 'includes', value: `判定：${source.verdict}` });
      expect(item.checks.filter((c) => c.kind === 'excludes')).toHaveLength(2);
    }
  });
}

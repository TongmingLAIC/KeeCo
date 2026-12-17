import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { z as LegacyZod } from 'zod/v3';

const require = createRequire(import.meta.url);
const consumers = [
  ['node_modules/@a2ui/lit', 'zod'],
  ['node_modules/@a2ui/web_core', 'zod'],
  ['node_modules/@flowgram.ai/form-materials', 'zod'],
  ['packages/contracts', 'zod-a2ui']
] as const;

describe('legacy schema consumers', () => {
  for (const [consumer, dependency] of consumers) {
    const localRequire = createRequire(join(process.cwd(), consumer, 'package.json'));
    const manifest = localRequire.resolve(dependency + '/package.json');
    for (const format of ['import', 'require']) {
      it(`${consumer} rejects oversized collections before parsing their elements (${format})`, async () => {
        const { z }: { z: typeof LegacyZod } =
          format === 'require'
            ? localRequire(dependency)
            : await import(pathToFileURL(join(dirname(manifest), 'index.js')).href);
        let visits = 0;
        const item = z.preprocess((value) => {
          visits++;
          return value;
        }, z.number());
        for (const [schema, input] of [
          [z.array(item).max(2), [1, 2, 3]],
          [z.array(item).length(2), [1, 2, 3]],
          [z.tuple([item]), [1, 2, 3]],
          [z.set(item).max(2), new Set([1, 2, 3])]
        ] as const) {
          for (const result of [schema.safeParse(input), await schema.safeParseAsync(input)]) {
            expect(result.success).toBe(false);
            expect(result.error?.issues.map((issue) => issue.code)).toEqual(['too_big']);
          }
        }
        expect(visits).toBe(0);
        const invalid = Array(10000).fill('invalid');
        const array = z.array(item);
        expect(array.safeParse(invalid).success).toBe(false);
        expect((await array.safeParseAsync(invalid)).success).toBe(false);
        expect(visits).toBeLessThan(100);
        const values = Array.from({ length: 130 }, (_, index) => index);
        const transformed = z.array(z.number().transform((value) => value + 1));
        expect(transformed.parse(values)).toEqual(values.map((value) => value + 1));
        expect(await transformed.parseAsync(values)).toEqual(transformed.parse(values));
      });
    }
  }
});

it('requires an own trust option to render links in Mermaid math', () => {
  const katex = createRequire(require.resolve('mermaid'))('katex');
  const link = String.raw`\href{https://example.org/}{x}`;
  const href = 'href="https://example.org/"';
  expect(katex.renderToString('x^2')).toContain('msup');
  expect(katex.renderToString(link, { trust: true })).toContain(href);
  expect(katex.renderToString(link, Object.create({ trust: true }))).not.toContain(href);
  expect(katex.renderToString(link, { trust: false })).not.toContain(href);
});

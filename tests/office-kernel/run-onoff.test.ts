import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import { openDocument } from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { zipFromParts } from '../../packages/plugins/src/modules/office/kernel/src/zip.js';
import { testHost } from './host.js';

/** Replace the shape's first paragraph with the given run markup. */
function deckWithRuns(runs: string) {
  const source = openDocument(createPresentation('AB'), testHost);
  const partName = source.model.slides[0]!.partName;
  const parts = Object.fromEntries(source.parts);
  const xml = new TextDecoder().decode(parts[partName]!);
  parts[partName] = new TextEncoder().encode(
    xml.replace(/<a:p>[\s\S]*?<\/a:p>/u, `<a:p>${runs}</a:p>`)
  );
  return openDocument(zipFromParts(parts), testHost);
}

test('reads b="on" as bold and i="true" as italic in the run model', () => {
  const runs = deckWithRuns(
    '<a:r><a:rPr b="on"/><a:t>A</a:t></a:r><a:r><a:rPr i="true"/><a:t>B</a:t></a:r>'
  ).model.slides[0]!.elements[0]!.paragraphs[0]!.runs;
  expect(runs.map((run) => [run.bold, run.italic])).toEqual([
    [true, undefined],
    [undefined, true]
  ]);
});

test('reads b="0" as not bold in the run model', () => {
  const runs = deckWithRuns(
    '<a:r><a:rPr b="0"/><a:t>A</a:t></a:r><a:r><a:rPr b="1"/><a:t>B</a:t></a:r>'
  ).model.slides[0]!.elements[0]!.paragraphs[0]!.runs;
  expect(runs.map((run) => run.bold)).toEqual([false, true]);
});

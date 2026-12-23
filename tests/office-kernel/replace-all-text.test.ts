import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument,
  searchDeckText
} from '../../packages/office-kernel/src/document.js';
import { zipFromParts } from '../../packages/office-kernel/src/zip.js';
import { capture } from './host.js';
import { testHost } from './host.js';

test('bulk replacement visits every match beyond the search preview window', () => {
  const source = openDocument(createPresentation('Replace'), testHost);
  const title = source.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
  const prepared = openDocument(
    applyCommands(
      source,
      [
        {
          type: 'setTextBody',
          elementId: title.elementId,
          stylePolicy: 'inheritFirstRun',
          paragraphs: [{ runs: [{ text: 'X '.repeat(101), fontSizeHundredths: 1200 }] }]
        }
      ],
      testHost
    ).output,
    testHost
  );
  expect(searchDeckText(prepared.model, 'X', undefined, title.elementId).locations).toHaveLength(
    100
  );
  const changed = applyCommands(
    prepared,
    [
      {
        type: 'replaceAllText',
        find: 'X',
        replacement: 'Y',
        expectedMatches: 101,
        elementId: title.elementId
      }
    ],
    testHost
  );
  expect(changed.shortcutReceipts[0]).toMatchObject({ matches: 101 });
  const text = inspectDocument(openDocument(changed.output, testHost)).slides[0]!.elements.find(
    (element) => element.elementId === title.elementId
  )!.text;
  expect(text).toBe('Y '.repeat(101));
  expect(searchDeckText(prepared.model, 'X', undefined, title.elementId).matchCount).toBe(101);
});

test('PPTX exact search and bulk replacement use the same non-overlapping positions', () => {
  const source = openDocument(createPresentation('Batch replacement'), testHost);
  const title = source.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
  const prepared = applyCommands(
    source,
    [
      {
        type: 'setTextBody',
        elementId: title.elementId,
        stylePolicy: 'inheritFirstRun',
        paragraphs: [{ runs: [{ text: 'ZQXV_' }, { text: 'REPL ZQXV_REPL' }] }]
      }
    ],
    testHost
  );
  const opened = openDocument(prepared.output, testHost);
  const search = searchDeckText(opened.model, 'ZQXV_REPL', undefined, title.elementId);
  expect(search.matchCount).toBe(2);
  expect(search.locations.map((match) => match.startScalar)).toEqual([0, 10]);
  expect(search.locations.every((match) => match.replaceable)).toBe(true);
  const changed = applyCommands(
    opened,
    [
      {
        type: 'replaceAllText',
        find: 'ZQXV_REPL',
        replacement: 'New',
        expectedMatches: search.matchCount,
        elementId: title.elementId
      }
    ],
    testHost
  );
  expect(changed.shortcutReceipts).toEqual([
    {
      type: 'replaceAllText',
      matches: 2,
      slideIds: [opened.model.slides[0]!.slideId],
      elementIds: [title.elementId]
    }
  ]);
  const view = inspectDocument(openDocument(changed.output, testHost));
  expect(
    view.slides[0]!.elements.find((element) => element.elementId === title.elementId)!.text
  ).toBe('New New');
  expect(
    inspectDocument(opened).slides[0]!.elements.find(
      (element) => element.elementId === title.elementId
    )!.text,
    'candidate construction must not modify the source'
  ).toBe('ZQXV_REPL ZQXV_REPL');
  expect(changed.impact.writeSet.objects).toEqual([title.elementId]);
});

test('PPTX bulk replacement rejects count mismatch and unsafe grapheme splits without writing', () => {
  const source = openDocument(createPresentation('Batch replacement'), testHost);
  const title = source.model.slides[0]!.elements.find(
    (element) => element.kind === 'shape' && element.capability === 'editableVerified'
  )!;
  const prepared = applyCommands(
    source,
    [
      {
        type: 'setTextBody',
        elementId: title.elementId,
        paragraphs: [{ runs: [{ text: 'aa á' }] }]
      }
    ],
    testHost
  );
  const opened = openDocument(prepared.output, testHost);
  expect(searchDeckText(opened.model, 'aa', undefined, title.elementId).matchCount).toBe(1);
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'replaceAllText',
          find: 'aa',
          replacement: 'bb',
          expectedMatches: 2,
          elementId: title.elementId
        }
      ],
      testHost
    )
  ).toThrow(/expected number/);
  const unsafe = searchDeckText(opened.model, 'a', undefined, title.elementId);
  expect(unsafe.matchCount).toBe(3);
  expect(unsafe.locations.at(-1)!.replaceable).toBe(false);
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'replaceAllText',
          find: 'a',
          replacement: 'b',
          expectedMatches: 3,
          elementId: title.elementId
        }
      ],
      testHost
    )
  ).toThrow(/safely editable/);
  expect(
    inspectDocument(opened).slides[0]!.elements.find(
      (element) => element.elementId === title.elementId
    )!.text
  ).toBe('aa á');
});

test('PPTX whole-deck replacement spans slides while slide scope stays local', () => {
  const source = openDocument(createPresentation('DeckNeedle'), testHost);
  const prepared = applyCommands(
    source,
    [
      {
        type: 'insertSlide',
        clientRef: 'second',
        title: 'DeckNeedle',
        afterSlideId: source.model.slides[0]!.slideId
      }
    ],
    testHost
  );
  const opened = openDocument(prepared.output, testHost);
  expect(opened.model.slides.length).toBe(2);
  expect(searchDeckText(opened.model, 'DeckNeedle').matchCount).toBe(2);
  expect(
    searchDeckText(opened.model, 'DeckNeedle', opened.model.slides[1]!.slideId).matchCount
  ).toBe(1);
  const changed = applyCommands(
    opened,
    [{ type: 'replaceAllText', find: 'DeckNeedle', replacement: 'Updated', expectedMatches: 2 }],
    testHost
  );
  const view = inspectDocument(openDocument(changed.output, testHost));
  expect(view.slides.length).toBe(2);
  expect(
    view.slides.every((slide) => slide.elements.some((element) => element.text === 'Updated'))
  ).toBe(true);
  expect(changed.shortcutReceipts[0]!.slideIds.length).toBe(2);
});

test('PPTX search does not mark an unknown nested text mapping as replaceable', () => {
  const source = openDocument(createPresentation('Needle'), testHost);
  const parts = new Map(source.parts);
  const name = source.model.slides[0]!.partName;
  const xml = new TextDecoder().decode(parts.get(name)!);
  const changed = xml.replace(
    /<a:p>.*?<\/a:p>/,
    '<a:p><a:r><a:t>Needle</a:t></a:r><a:extLst><a:ext uri="x"><a:t>unmapped</a:t></a:ext></a:extLst></a:p>'
  );
  expect(changed).not.toBe(xml);
  parts.set(name, new TextEncoder().encode(changed));
  const opened = openDocument(zipFromParts(Object.fromEntries(parts)), testHost);
  const element = opened.model.slides[0]!.elements[0]!;
  expect(element.text).toBe('Needle');
  expect(element.capability).toBe('preserveOnly');
  const search = searchDeckText(opened.model, 'Needle');
  expect(search.matchCount).toBe(1);
  expect(search.locations[0]!.replaceable).toBe(false);
  const error = capture(() =>
    applyCommands(
      opened,
      [{ type: 'replaceAllText', find: 'Needle', replacement: 'Safe', expectedMatches: 1 }],
      testHost
    )
  );
  expect((error as Error).message).toMatch(/safely editable/);
});

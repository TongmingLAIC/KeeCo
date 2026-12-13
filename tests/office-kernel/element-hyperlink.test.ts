import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { testHost } from './host.js';

function firstElement(opened: ReturnType<typeof openDocument>) {
  return inspectDocument(opened).slides[0]!.elements[0]!;
}
function relsOf(opened: ReturnType<typeof openDocument>, slidePart: string) {
  const slash = slidePart.lastIndexOf('/');
  const name = `${slidePart.slice(0, slash)}/_rels/${slidePart.slice(slash + 1)}.rels`;
  const bytes = opened.parts.get(name);
  return bytes ? new TextDecoder().decode(bytes) : '';
}

test('attaches an external hyperlink and reports it on inspect', () => {
  const opened = openDocument(createPresentation('链接'), testHost);
  const elementId = firstElement(opened).elementId;
  const applied = applyCommands(
    opened,
    [{ type: 'setElementHyperlink', elementId, url: 'https://keeco.example/a?b=1' }],
    testHost
  );
  expect(applied.certificate.f2).toBe('pass');
  const reopened = openDocument(applied.output, testHost);
  expect(firstElement(reopened).hyperlink).toBe('https://keeco.example/a?b=1');
  const rels = relsOf(reopened, reopened.model.slides[0]!.partName);
  expect(rels).toMatch(/Type="[^"]*\/hyperlink"/);
  expect(rels).toMatch(/Target="https:\/\/keeco\.example\/a\?b=1"/);
  expect(rels).toMatch(/TargetMode="External"/);
});

test('replaces an existing hyperlink without duplicating the hlinkClick', () => {
  const opened = openDocument(createPresentation('改链接'), testHost);
  const elementId = firstElement(opened).elementId;
  const first = applyCommands(
    opened,
    [{ type: 'setElementHyperlink', elementId, url: 'https://a.example/' }],
    testHost
  );
  const second = applyCommands(
    openDocument(first.output, testHost),
    [{ type: 'setElementHyperlink', elementId, url: 'mailto:hi@keeco.example' }],
    testHost
  );
  expect(second.certificate.f2).toBe('pass');
  const reopened = openDocument(second.output, testHost);
  expect(firstElement(reopened).hyperlink).toBe('mailto:hi@keeco.example');
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml.match(/<a:hlinkClick /g)?.length).toBe(1);
});

test('clears the hyperlink and its relationship with an empty url', () => {
  const opened = openDocument(createPresentation('清链接'), testHost);
  const elementId = firstElement(opened).elementId;
  const linked = applyCommands(
    opened,
    [{ type: 'setElementHyperlink', elementId, url: 'https://a.example/' }],
    testHost
  );
  const cleared = applyCommands(
    openDocument(linked.output, testHost),
    [{ type: 'setElementHyperlink', elementId, url: '' }],
    testHost
  );
  expect(cleared.certificate.f2).toBe('pass');
  const reopened = openDocument(cleared.output, testHost);
  expect(firstElement(reopened).hyperlink).toBeUndefined();
  const xml = new TextDecoder().decode(reopened.parts.get(reopened.model.slides[0]!.partName)!);
  expect(xml).not.toMatch(/<a:hlinkClick/);
  expect(relsOf(reopened, reopened.model.slides[0]!.partName)).not.toMatch(/\/hyperlink"/);
});

test('rejects a non-http url and an unknown element', () => {
  const opened = openDocument(createPresentation('非法链接'), testHost);
  const elementId = firstElement(opened).elementId;
  expect(() =>
    applyCommands(
      opened,
      [{ type: 'setElementHyperlink', elementId, url: 'javascript:alert(1)' }],
      testHost
    )
  ).toThrow(/url/);
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'setElementHyperlink',
          elementId: '00000000-0000-5000-8000-000000000000',
          url: 'https://a.example/'
        }
      ],
      testHost
    )
  ).toThrow();
});

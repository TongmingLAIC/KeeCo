import { expect, test } from 'vitest';
import { createPresentation } from '../../packages/plugins/src/modules/office/kernel/src/create.js';
import {
  applyCommands,
  openDocument,
  type OpenedDocument
} from '../../packages/plugins/src/modules/office/kernel/src/document.js';
import { validateCommands } from '../../packages/plugins/src/modules/office/kernel/src/validate-command.js';
import {
  elementsByNs,
  NS,
  parseXml
} from '../../packages/plugins/src/modules/office/kernel/src/xml.js';
import { testHost } from './host.js';

function topShapes(opened: OpenedDocument) {
  return opened.model.slides[0]!.elements.filter((element) => !element.parentId);
}

test('wraps two sibling shapes into a group that keeps their absolute positions', () => {
  const opened = openDocument(createPresentation('组合'), testHost);
  const [title, body] = topShapes(opened);
  expect(title).toBeTruthy();
  expect(body).toBeTruthy();

  const result = applyCommands(
    opened,
    [
      {
        type: 'groupElements',
        slideId: opened.model.slides[0]!.slideId,
        elementIds: [title!.elementId, body!.elementId],
        name: '编组 1'
      }
    ],
    testHost
  );
  expect(result.certificate.f2).toBe('pass');

  const reopened = openDocument(result.output, testHost);
  const group = reopened.model.slides[0]!.elements.find((element) => element.kind === 'group');
  expect(group).toBeTruthy();
  const children = reopened.model.slides[0]!.elements.filter(
    (element) => element.parentId === group!.elementId
  );
  expect(children.map((child) => child.elementId).sort()).toEqual(
    [title!.elementId, body!.elementId].sort()
  );
  // Positions survive verbatim: the group frame is the bounding box and its
  // child space equals that box, so each child keeps its own off/ext.
  const afterTitle = children.find((child) => child.elementId === title!.elementId)!;
  expect(afterTitle.xEmu).toBe(title!.xEmu);
  expect(afterTitle.yEmu).toBe(title!.yEmu);
  expect(afterTitle.cxEmu).toBe(title!.cxEmu);
  expect(afterTitle.cyEmu).toBe(title!.cyEmu);

  const root = parseXml(reopened.parts.get(group!.partName)!);
  const native = elementsByNs(root, NS.presentation, 'grpSp')[0]!;
  const name = elementsByNs(native, NS.presentation, 'cNvPr')[0]!;
  expect(name.attrs.find((item) => item.localName === 'name')?.value).toBe('编组 1');
});

test('ungroups a group, lifting its children with absolute positions preserved', () => {
  const opened = openDocument(createPresentation('取消组合'), testHost);
  const [title, body] = topShapes(opened);
  const grouped = applyCommands(
    opened,
    [
      {
        type: 'groupElements',
        slideId: opened.model.slides[0]!.slideId,
        elementIds: [title!.elementId, body!.elementId]
      }
    ],
    testHost
  );
  const reopened = openDocument(grouped.output, testHost);
  const group = reopened.model.slides[0]!.elements.find((element) => element.kind === 'group')!;
  const beforeChildren = reopened.model.slides[0]!.elements.filter(
    (element) => element.parentId === group.elementId
  );

  const ungrouped = applyCommands(
    reopened,
    [{ type: 'ungroupElement', elementId: group.elementId }],
    testHost
  );
  expect(ungrouped.certificate.f2).toBe('pass');

  const after = openDocument(ungrouped.output, testHost);
  expect(after.model.slides[0]!.elements.some((element) => element.kind === 'group')).toBe(false);
  expect(
    after.model.slides[0]!.elements.some((element) => element.parentId === group.elementId)
  ).toBe(false);
  for (const child of beforeChildren) {
    const lifted = after.model.slides[0]!.elements.find(
      (element) => element.elementId === child.elementId
    )!;
    expect(lifted.parentId).toBeUndefined();
    expect(lifted.xEmu).toBe(child.xEmu);
    expect(lifted.yEmu).toBe(child.yEmu);
    expect(lifted.cxEmu).toBe(child.cxEmu);
    expect(lifted.cyEmu).toBe(child.cyEmu);
  }
});

test('rejects grouping fewer than two objects and grouping across slides', () => {
  const opened = openDocument(createPresentation('校验'), testHost);
  const [title] = topShapes(opened);
  expect(() =>
    validateCommands([
      {
        type: 'groupElements',
        slideId: opened.model.slides[0]!.slideId,
        elementIds: [title!.elementId]
      }
    ])
  ).toThrow();
});

test('rejects ungrouping a shape that is not a group', () => {
  const opened = openDocument(createPresentation('非组'), testHost);
  const [title] = topShapes(opened);
  expect(() =>
    applyCommands(opened, [{ type: 'ungroupElement', elementId: title!.elementId }], testHost)
  ).toThrow(/only a group can be ungrouped/i);
});

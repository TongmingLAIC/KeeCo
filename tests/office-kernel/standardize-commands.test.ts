import { expect, test } from 'vitest';
import {
  applyCommands,
  inspectDocument,
  openDocument
} from '../../packages/office-kernel/src/document.js';
import { createPresentation } from '../../packages/office-kernel/src/create.js';
import { OfficeError } from '../../packages/office-kernel/src/protocol.js';
import { testHost } from './host.js';

const agenda = [
  '一、研究背景与意义',
  '二、记忆分层架构',
  '三、存储与检索机制',
  '四、遗忘与记忆管理',
  '五、记忆与推理/规划的耦合',
  '六、个性化与多Agent共享记忆',
  '七、评估基准与可信性',
  '八、前沿方向与总结展望'
];

test('eight agenda items fit on one slide and the next slide follows it', () => {
  const opened = openDocument(createPresentation('封面'), testHost);
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'insertSlide',
        clientRef: 'agenda',
        layout: 'agenda',
        title: '目录',
        bullets: agenda
      },
      {
        type: 'insertSlide',
        clientRef: 'next',
        title: '下一页',
        afterSlideId: 'agenda'
      }
    ],
    testHost
  );
  const slides = inspectDocument(openDocument(candidate.output, testHost)).slides;
  expect(slides).toHaveLength(3);
  const pageText = slides
    .slice(1)
    .map((slide) => slide.elements.map((item) => item.text).join('\n'));
  expect(pageText[0]).toContain('目录');
  expect(pageText[0]).toContain(agenda[0]);
  expect(pageText[0]).toContain(agenda[5]);
  for (const item of agenda) expect(pageText[0]).toContain(item);
  expect(pageText[1]).toContain('下一页');
  expect(candidate.allocatedIds['agenda:2']).toBeUndefined();
});

test('a JSON string of bullets preserves all eight agenda items on one slide', () => {
  const opened = openDocument(createPresentation('封面'), testHost);
  const candidate = applyCommands(
    opened,
    [
      {
        type: 'insertSlide',
        clientRef: 'agenda',
        layout: 'agenda',
        title: '目录',
        bullets: JSON.stringify(agenda)
      } as unknown as Parameters<typeof applyCommands>[1][number]
    ],
    testHost
  );
  const slides = inspectDocument(openDocument(candidate.output, testHost)).slides;
  expect(slides).toHaveLength(2);
  const continued = slides[1]?.elements.map((item) => item.text).join('\n') ?? '';
  expect(continued).toContain(agenda[6]);
  expect(continued).toContain(agenda[7]);
});

test('an empty replacement precondition cannot overwrite an existing title', () => {
  const opened = openDocument(createPresentation('封面'), testHost);
  const title = inspectDocument(opened).slides[0]?.elements.find((item) =>
    /title/i.test(item.name)
  );
  expect(title).toBeTruthy();
  expect(() =>
    applyCommands(
      opened,
      [
        {
          type: 'replaceText',
          elementId: title!.elementId,
          expectedText: '',
          text: '—— 智能体记忆技术全景研究'
        }
      ],
      testHost
    )
  ).toThrow(/requires expectedText/);
  expect(
    inspectDocument(opened).slides[0]?.elements.find((item) => item.elementId === title!.elementId)
      ?.text
  ).toBe('封面');
  const written = applyCommands(
    opened,
    [
      {
        type: 'setTextBody',
        elementId: title!.elementId,
        paragraphs: [{ runs: [{ text: '—— 智能体记忆技术全景研究' }] }]
      }
    ],
    testHost
  );
  const next = inspectDocument(openDocument(written.output, testHost));
  const text = next.slides[0]?.elements.find((item) => item.elementId === title!.elementId)?.text;
  expect(text).toBe('—— 智能体记忆技术全景研究');
});

test('setTextBody drops an empty expectedText and still rejects a foreign field', () => {
  const opened = openDocument(createPresentation('封面'), testHost);
  const title = inspectDocument(opened).slides[0]?.elements.find((item) =>
    /title/i.test(item.name)
  );
  const written = applyCommands(
    opened,
    [
      {
        type: 'setTextBody',
        elementId: title!.elementId,
        paragraphs: [{ runs: [{ text: '副标题' }] }],
        expectedText: ''
      } as unknown as Parameters<typeof applyCommands>[1][number]
    ],
    testHost
  );
  const text = inspectDocument(openDocument(written.output, testHost)).slides[0]?.elements.find(
    (item) => item.elementId === title!.elementId
  )?.text;
  expect(text).toBe('副标题');

  const smuggled = {
    type: 'setTextBody',
    elementId: title!.elementId,
    paragraphs: [{ runs: [{ text: '副标题' }] }],
    imageBase64: 'do-not-keep'
  } as unknown as Parameters<typeof applyCommands>[1][number];
  try {
    applyCommands(opened, [smuggled], testHost);
    expect.fail('foreign field must still fail');
  } catch (error) {
    expect(error).toBeInstanceOf(OfficeError);
    expect((error as OfficeError).message).toMatch(/invalid arguments: commands\[0\]/);
    expect((error as OfficeError).message).toMatch(/imageBase64/);
    expect((error as OfficeError).message).toMatch(/Supply correct parameters before retrying/);
    expect((error as OfficeError).message).not.toContain('do-not-keep');
  }
});

test('replaceText with the wrong current text is still rejected', () => {
  const opened = openDocument(createPresentation('封面'), testHost);
  const title = inspectDocument(opened).slides[0]?.elements.find((item) =>
    /title/i.test(item.name)
  );
  try {
    applyCommands(
      opened,
      [
        {
          type: 'replaceText',
          elementId: title!.elementId,
          expectedText: '不存在的原文',
          text: '新文字'
        }
      ],
      testHost
    );
    expect.fail('mismatched expectedText must still fail');
  } catch (error) {
    expect((error as OfficeError).code).toBe('textPreconditionFailed');
  }
});

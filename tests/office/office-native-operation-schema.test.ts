import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  officeOperationArgumentSchema,
  parseInvocation
} from '../../packages/office/src/arguments.js';

vi.mock('@keeco/office', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@keeco/office')>()),
  officeOperationArgumentSchema,
  parseInvocation
}));
import { officeBuiltinTools } from '../../packages/plugins/src/modules/office/tools.js';

const tools = officeBuiltinTools({ invokeWithContext: vi.fn() } as never);
const outline = {
  title: '稳定性改进',
  designMode: 'newTheme',
  theme: 'business',
  replaceExisting: true,
  pages: [{ title: '当前问题', purpose: '说明真实验证发现的问题' }]
};
const tool = (name: string) => tools.find((t) => t.id === `office.${name}`)!;

it('publishes ordinary reads and edits through the standard activity declaration', () => {
  expect(tool('render').activity).toBe('fileRead');
  expect(tool('transact').activity).toBe('fileWrite');
  expect(tool('export').activity).toBe('tool');
});

it('rejects a mistyped digest as an argument error before authorization or concurrency checks', () => {
  const args = {
    documentId: 'document',
    baseVersion: 4,
    baseDigest: 'a'.repeat(63),
    commands: [{ type: 'setTextBody', blockId: 'p1', text: '保存内容' }]
  };
  expect(tool('transact').schema.safeParse({ arguments: args }).success).toBe(false);
  expect(() => parseInvocation('transact', JSON.stringify(args))).toThrow('received 63');
  expect(
    tool('transact').schema.safeParse({ arguments: { ...args, baseDigest: 'a'.repeat(64) } })
      .success
  ).toBe(true);
});

it('publishes and validates the same command discriminator for theme previews and writes', () => {
  const base = { documentId: 'document', baseVersion: 5, baseDigest: 'a'.repeat(64) };
  const commands = [{ type: 'rearrangeTheme', theme: 'civic', variant: 'government' }];
  for (const operation of ['render', 'transact'] as const) {
    const args = { ...base, ...(operation === 'render' ? { slideId: 'slide' } : {}), commands };
    expect(tool(operation).schema.safeParse({ arguments: args }).success).toBe(true);
    expect(() => parseInvocation(operation, JSON.stringify(args))).not.toThrow();
    const schema = officeOperationArgumentSchema(operation, {
      documentId: { type: 'string' },
      targetVersion: { type: 'integer' },
      baseVersion: { type: 'integer' },
      baseDigest: { type: 'string' },
      title: { type: 'string' },
      format: { type: 'string' }
    });
    const property = (schema.properties as Record<string, { items: { required: string[] } }>)
      .commands!;
    expect(property.items.required).toEqual(['type']);
    const wrong = { ...args, commands: [{ command: 'rearrangeTheme', theme: 'civic' }] };
    expect(tool(operation).schema.safeParse({ arguments: wrong }).success).toBe(false);
    expect(() => parseInvocation(operation, JSON.stringify(wrong))).toThrow('commands[0].type');
  }
  expect(
    tool('render').schema.safeParse({
      arguments: {
        ...base,
        slideId: 'slide',
        commands: [{ type: 'deleteSlide', slideId: 'slide' }]
      }
    }).success
  ).toBe(false);
});

it('exposes explicit multi-frame text mapping through the native generatepage contract', () => {
  const arguments_ = {
    documentId: 'document',
    generationId: 'generation',
    pageIndex: 1,
    plan: {
      slides: [
        {
          title: '目录',
          textBodies: [
            { elementId: 'body-one', paragraphs: ['01 当前进度', '02 数据'] },
            { elementId: 'body-two', paragraphs: ['03 下一步'] }
          ]
        }
      ]
    }
  };
  expect(tool('generatepage').schema.safeParse({ arguments: arguments_ }).success).toBe(true);
  expect(() => parseInvocation('generatepage', JSON.stringify(arguments_))).not.toThrow();
  expect(
    tool('generatepage').schema.safeParse({
      arguments: {
        ...arguments_,
        plan: { slides: [{ textBodies: [{ elementId: 'body-one', paragraphs: [1] }] }] }
      }
    }).success
  ).toBe(false);
});

it('offers theme-cover previews before a document exists through the native render tool', () => {
  for (const arguments_ of [{ theme: 'briefing', title: '季度汇报' }, { documentId: 'document' }]) {
    expect(tool('render').schema.safeParse({ arguments: arguments_ }).success).toBe(true);
    expect(() => parseInvocation('render', JSON.stringify(arguments_))).not.toThrow();
  }
  expect(tool('render').schema.safeParse({ arguments: { title: '缺少目标' } }).success).toBe(false);
});

it('native schemas admit more than 30 pages, page 31 and titles beyond 64 characters', () => {
  const title =
    'Resource-aware presentation generation preserves complete titles beyond sixty-four characters';
  const expanded = {
    ...outline,
    pages: Array.from({ length: 61 }, () => ({ title, purpose: '完整内容' }))
  };
  expect(
    tool('startgeneration').schema.safeParse({
      arguments: { documentId: 'document', outline: expanded }
    }).success
  ).toBe(true);
  expect(
    tool('generatepage').schema.safeParse({
      arguments: {
        documentId: 'document',
        generationId: 'generation',
        pageIndex: 31,
        plan: { slides: [{ title }] }
      }
    }).success
  ).toBe(true);
  expect(
    tool('compose').schema.safeParse({
      arguments: {
        documentId: 'document',
        baseVersion: 1,
        baseDigest: 'a'.repeat(64),
        plan: {
          title,
          slides: expanded.pages.map((page, index) => ({
            title: page.title,
            clientRef: `page-${index}`
          }))
        }
      }
    }).success
  ).toBe(true);
});

it('advertises the actual generation controls and refuses irrelevant revision controls before dispatch', () => {
  const native = tool('startgeneration');
  const json = z.toJSONSchema(native.schema, { io: 'input' });
  const args = (
    json.properties as Record<
      string,
      { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean }
    >
  ).arguments!;
  expect(Object.keys(args.properties).sort()).toEqual(['documentId', 'outline']);
  expect(args.required).toEqual(['documentId', 'outline']);
  expect(args.additionalProperties).toBe(false);
  const valid = { documentId: '019a0010-0000-7000-8000-000000000001', outline };
  expect(native.schema.safeParse({ arguments: valid }).success).toBe(true);
  expect(() => parseInvocation('startgeneration', JSON.stringify(valid))).not.toThrow();
  for (const invalid of [
    { ...valid, baseVersion: 1 },
    { ...valid, baseDigest: '0'.repeat(64) },
    { documentId: valid.documentId },
    { outline }
  ]) {
    expect(native.schema.safeParse({ arguments: invalid }).success).toBe(false);
  }
});

it('all native operations publish closed operation-specific controls and preserve exact document identifiers', () => {
  for (const native of tools) {
    const parsed = native.schema.safeParse({ arguments: { tenantId: 'untrusted' } });
    expect(parsed.success, native.id).toBe(false);
  }
  const id = '019a0010-0000-7000-8000-000000000001';
  expect(tool('inspect').schema.parse({ arguments: { documentId: id } })).toEqual({
    arguments: { documentId: id }
  });
  expect(tool('capabilities').schema.safeParse({ arguments: {} }).success).toBe(true);
  expect(tool('capabilities').schema.safeParse({ arguments: { format: 'docx' } }).success).toBe(
    true
  );
  expect(tool('create').schema.safeParse({ arguments: { title: 'Report' } }).success).toBe(false);
  expect(
    tool('create').schema.safeParse({ arguments: { title: 'Report', format: 'docx' } }).success
  ).toBe(true);
  expect(tool('capabilities').schema.safeParse({ arguments: { documentId: id } }).success).toBe(
    false
  );
  expect(tool('open').schema.safeParse({ arguments: {} }).success).toBe(false);
  expect(tool('open').schema.safeParse({ arguments: { attachmentId: id } }).success).toBe(true);
});

it('uses the actual parser for conditional inspect and preview combinations', () => {
  const invalid = { documentId: 'document', sourceSearch: 'text', sourceOffset: 1 };
  expect(() => parseInvocation('inspect', JSON.stringify(invalid))).toThrow();
  expect(tool('inspect').schema.safeParse({ arguments: invalid }).success).toBe(false);
  expect(
    tool('render').schema.safeParse({ arguments: { documentId: 'document', theme: 'default' } })
      .success
  ).toBe(false);
  const json = z.toJSONSchema(tool('generatepage').schema, { io: 'input' });
  expect(
    Object.keys(
      (json.properties!.arguments as { properties: Record<string, unknown> }).properties
    ).sort()
  ).toEqual(['documentId', 'generationId', 'overwrite', 'pageIndex', 'plan']);
  const page = {
    arguments: {
      documentId: 'document',
      generationId: 'generation',
      pageIndex: 1,
      overwrite: true,
      plan: { slots: { 'list:事项': [['需求', '进展']] } }
    }
  };
  expect(tool('generatepage').schema.parse(page)).toEqual(page);
});

it('publishes the formal deck plan and rejects the failed slides-as-outline shape', async () => {
  const { composeDeck } = await import('@keeco/office-kernel');
  const args = {
    documentId: 'document',
    baseVersion: 1,
    baseDigest: 'a'.repeat(64),
    plan: {
      title: '稳定性改进',
      designMode: 'newTheme',
      replaceExisting: true,
      slides: [{ clientRef: 'overview', title: '验收要求', bullets: ['尚待真实验证'] }]
    }
  };
  const parsed = tool('compose').schema.parse({ arguments: args }) as { arguments: typeof args };
  expect(() =>
    composeDeck(parsed.arguments.plan as Parameters<typeof composeDeck>[0])
  ).not.toThrow();
  for (const plan of [
    outline.pages,
    { title: '稳定性改进', pages: outline.pages },
    { kind: 'pptx', ...args.plan }
  ])
    expect(tool('compose').schema.safeParse({ arguments: { ...args, plan } }).success).toBe(false);
  expect(
    tool('compose').schema.safeParse({ arguments: { documentId: 'document', plan: args.plan } })
      .success
  ).toBe(false);
  expect(
    tool('generatepage').schema.safeParse({
      arguments: {
        documentId: 'document',
        plan: { ...args.plan, slides: [...args.plan.slides, ...args.plan.slides] }
      }
    }).success
  ).toBe(false);
});

it('accepts a single canvas plan with a slide-wide editable path', () => {
  const plan = {
    layout: 'canvas',
    drawing: [{ kind: 'path', name: '视线', path: 'M 50 30 L 50 60', stroke: 'soft' }]
  };
  const args = { documentId: 'document', generationId: 'generation', pageIndex: 1, plan };
  expect(tool('generatepage').schema.safeParse({ arguments: args }).success).toBe(true);
  expect(
    tool('generatepage').schema.safeParse({ arguments: { ...args, plan: { slides: [plan] } } })
      .success
  ).toBe(true);
});

it('generatepage requires stable task and page addressing while inheriting title from the outline', () => {
  expect(
    tool('generatepage').schema.safeParse({
      arguments: {
        documentId: 'document',
        pageIndex: 2,
        generationId: 'generation',
        plan: { slides: [{ bullets: ['目录内容'] }] }
      }
    }).success
  ).toBe(true);
  expect(
    tool('compose').schema.safeParse({
      arguments: {
        documentId: 'document',
        baseVersion: 1,
        baseDigest: 'a'.repeat(64),
        plan: { slides: [{ bullets: ['目录内容'] }] }
      }
    }).success
  ).toBe(false);
});

it('rejects implicit next-page addressing and per-slide theme before dispatch', () => {
  const valid = {
    documentId: 'document',
    generationId: 'generation',
    pageIndex: 1,
    plan: { slides: [{ bullets: ['Content'] }] }
  };
  expect(tool('generatepage').schema.safeParse({ arguments: valid }).success).toBe(true);
  for (const field of ['generationId', 'pageIndex']) {
    const invalid: Record<string, unknown> = { ...valid };
    delete invalid[field];
    expect(tool('generatepage').schema.safeParse({ arguments: invalid }).success).toBe(false);
  }
  expect(
    tool('generatepage').schema.safeParse({
      arguments: { ...valid, plan: { slides: [{ theme: 'tech' }] } }
    }).success
  ).toBe(false);
});

it('refuses a catalog key in create.theme instead of silently generating an unthemed document', () => {
  for (const format of ['docx', 'xlsx', 'pptx']) {
    const invalid = {
      format,
      title: 'Theme contract',
      theme: `builtin.office.theme.briefing.${format}`
    };
    expect(() => parseInvocation('create', JSON.stringify(invalid))).toThrow('short theme id');
    expect(tool('create').schema.safeParse({ arguments: invalid }).success).toBe(false);
    expect(() =>
      parseInvocation('create', JSON.stringify({ ...invalid, theme: 'briefing' }))
    ).not.toThrow();
  }
});

it.each(['briefing', 'launch', 'defense', 'civic', 'studio', 'plain'])(
  'keeps native outline theme %s consistent with the parser',
  (theme) => {
    const args = { documentId: 'document', outline: { ...outline, theme } };
    expect(tool('startgeneration').schema.safeParse({ arguments: args }).success).toBe(true);
    expect(tool('updateoutline').schema.safeParse({ arguments: args }).success).toBe(true);
    expect(() => parseInvocation('startgeneration', JSON.stringify(args))).not.toThrow();
  }
);

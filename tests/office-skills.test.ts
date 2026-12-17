import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { InMemoryDocumentStore } from '@keeco/document';
import { newEntityId } from '@keeco/ids';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { artifactsSkillAccess } from '@keeco/execution-plane';
import { InMemorySkillStore, SkillService } from '@keeco/skills';
import { pluginKeyEnabled } from '@keeco/plugins/composition';
import { searchToolCatalog } from '../packages/plugins/src/modules/sessions/discovery.js';
import { memoryOfficeTemplateCatalog } from '../packages/plugins/src/modules/office/template-catalog.js';
import { validateOutline } from '../packages/plugins/src/modules/office/service/src/generation.js';
import {
  OFFICE_SKILL_ACTOR,
  docxStructureFailures,
  officeSkillDefinitions,
  officeSkillEvaluationTasks,
  pptStructureFailures,
  xlsxStructureFailures
} from '@keeco/plugins/documents';
import { createOfficePlugin } from '@keeco/plugins/documents';
import {
  DOCX_AUTHORING_GUIDANCE,
  OFFICE_TOOLS,
  PPTX_INSERT_SLIDE_GUIDANCE
} from '../packages/plugins/src/modules/office/service/src/tools.js';

const officePluginOptions = {
  store: new InMemoryDocumentStore(),
  attachments: {
    async read() {
      throw new Error('unused');
    },
    async publish(_actor: unknown, id: string, name: string) {
      return { id, name };
    }
  },
  installationAuthorizer: { authorize: async () => true }
};

function officeSkills() {
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const service = new SkillService(
    new InMemorySkillStore(),
    undefined,
    artifactsSkillAccess(artifacts)
  );
  return { artifacts, service };
}

it('publishes Office skills with reference files and plugin keys', async () => {
  const { artifacts, service } = officeSkills();
  const tenantId = newEntityId();
  const ctx = new Context();
  const fiber = ctx.plugin(
    createOfficePlugin({ ...officePluginOptions, skills: service, skillArtifacts: artifacts })
  );
  await fiber;
  try {
    await ctx.officeSkills.ensure(tenantId);
    await ctx.officeSkills.ensure(tenantId);
    const skills = await service.listSkills(tenantId);
    expect(skills).toHaveLength(officeSkillDefinitions.length);
    expect(skills.map((skill) => skill.key).sort()).toEqual(
      officeSkillDefinitions.map((skill) => skill.key).sort()
    );
    const report = skills.find((skill) => skill.key === 'builtin.office.report-pptx')!;
    const review = skills.find((skill) => skill.key === 'builtin.office.cross-document-review')!;
    expect((await service.readInstruction(tenantId, review.latestRevisionId!)).text).toContain(
      '只读复核'
    );
    expect(
      (
        await service.readInstruction(tenantId, review.latestRevisionId!, {
          path: 'references/decisions.md'
        })
      ).text
    ).toContain('舍入');
    const decision = skills.find((skill) => skill.key === 'builtin.office.goal-decision-review')!;
    const method = await service.readInstruction(tenantId, decision.latestRevisionId!);
    expect(method.text).toContain('PDCA');
    expect((await service.readInstruction(tenantId, review.latestRevisionId!)).text).not.toContain(
      'PDCA'
    );
    expect(
      (
        await service.readInstruction(tenantId, decision.latestRevisionId!, {
          path: 'references/pilot.md'
        })
      ).text
    ).toContain('5.8 分钟');
    expect(report.createdBy).toBe(OFFICE_SKILL_ACTOR);
    expect(report.latestRevisionNumber).toBe(1);
    const revision = await service.getRevision(tenantId, report.latestRevisionId!);
    expect(revision.manifest).toMatchObject({
      pluginKeys: ['keeco-office'],
      entry: 'SKILL.md'
    });
    const layouts = await service.readInstruction(tenantId, report.latestRevisionId!, {
      path: 'references/layouts.md'
    });
    expect(layouts.text).toContain('bullets');
    expect(layouts.text).toContain('picture');
    expect(layouts.text).toContain('新文稿不要请求这些名称');
    const example = await service.readInstruction(tenantId, report.latestRevisionId!, {
      path: 'references/example-plan.json'
    });
    expect(() => validateOutline(JSON.parse(example.text))).not.toThrow();
    expect((await service.readInstruction(tenantId, report.latestRevisionId!)).text).toContain(
      'generatepage'
    );
    const guide = skills.find((skill) => skill.key === 'builtin.office.theme-guide')!;
    expect((await service.readInstruction(tenantId, guide.latestRevisionId!)).text).toContain(
      'rearrangeTheme'
    );
    const scenes = await service.readInstruction(tenantId, guide.latestRevisionId!, {
      path: 'references/scenes.md'
    });
    expect(scenes.text).toContain('briefing');
    expect(scenes.text).toContain('内容模板不能带 `variant`');
    expect((await service.readInstruction(tenantId, guide.latestRevisionId!)).text).toContain(
      '用户选了非默认配色时带上该 `variant`'
    );
    const fromTemplate = skills.find((skill) => skill.key === 'builtin.office.template-pptx')!;
    expect(
      (await service.readInstruction(tenantId, fromTemplate.latestRevisionId!)).text
    ).toContain('preserveTemplate');
    const pages = await service.readInstruction(tenantId, fromTemplate.latestRevisionId!, {
      path: 'references/pages.md'
    });
    for (const name of ['周例会汇报', '方案提案', '季度经营复盘']) {
      expect(pages.text).toContain(name);
    }
    const notice = skills.find((skill) => skill.key === 'builtin.office.official-doc')!;
    expect((await service.readInstruction(tenantId, notice.latestRevisionId!)).text).toContain(
      '发文字号'
    );
  } finally {
    await fiber.dispose();
  }
});

it('stops publishing Office skills after the plugin is disposed', async () => {
  const { artifacts, service } = officeSkills();
  const ctx = new Context();
  const fiber = ctx.plugin(
    createOfficePlugin({ ...officePluginOptions, skills: service, skillArtifacts: artifacts })
  );
  await fiber;
  const catalog = ctx.officeSkills;
  await fiber.dispose();
  await expect(catalog.ensure(newEntityId())).rejects.toThrow('停用');
});

it('keeps Office tool descriptions on parameter contracts', () => {
  expect(DOCX_AUTHORING_GUIDANCE).not.toContain('For a long Word report');
  expect(DOCX_AUTHORING_GUIDANCE).toContain('replaceExisting');
  expect(PPTX_INSERT_SLIDE_GUIDANCE).toContain('Never drop content');
  expect(PPTX_INSERT_SLIDE_GUIDANCE).not.toContain('steps 4');
  expect(PPTX_INSERT_SLIDE_GUIDANCE).toContain(
    'A shipped theme accepts only the layouts in that file'
  );
  expect(PPTX_INSERT_SLIDE_GUIDANCE).not.toContain('Use layout "bullets"');
  const listthemes = OFFICE_TOOLS.find((tool) => tool.name === 'listthemes');
  expect(listthemes?.description).toContain('docx');
  expect(listthemes?.description).toContain('content template');
  const create = OFFICE_TOOLS.find((tool) => tool.name === 'create');
  expect(create?.description).toContain('Optional variant recolors a shipped theme');
});

it('surfaces template lookup in initial presentation tool discovery', () => {
  const tools = OFFICE_TOOLS.map((tool) => ({
    id: 'office.' + tool.name,
    description: tool.description,
    inputSchema: {}
  }));
  const discovery = searchToolCatalog(tools, { query: '创建 PPT 演示文稿 幻灯片 文档生成' });
  expect(discovery.loadedTools).toContain('office.listtemplates');
});

it('supplies format-specific authoring guidance when a model creates an Office file', async () => {
  const ctx = new Context();
  const templates = memoryOfficeTemplateCatalog();
  const plugin = ctx.plugin(createOfficePlugin({ ...officePluginOptions, templates }));
  await plugin;
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const invoke = (operation: string, args: object) => {
    const callId = newEntityId();
    return ctx.office.invokeWithContext(
      { actor, installationId: 'local', callId, turnId: 'test', source: 'model' },
      operation,
      JSON.stringify(args),
      callId
    );
  };
  try {
    const created = (await invoke('create', { title: '试点方案', format: 'pptx' })) as {
      documentId: string;
      authoringGuide: unknown;
    };
    const expectedGuide = (key: string) => {
      const { instruction, version } = officeSkillDefinitions.find((entry) => entry.key === key)!;
      return { key, version, instruction };
    };
    expect(created.authoringGuide).toEqual(expectedGuide('builtin.office.report-pptx'));
    for (const [format, guide] of [
      ['docx', 'word-report'],
      ['xlsx', 'excel-table']
    ] as const) {
      const draft = await invoke('create', { title: '试点进度', format });
      expect(draft).toMatchObject({ authoringGuide: expectedGuide('builtin.office.' + guide) });
      expect(draft).not.toHaveProperty('draftReview');
    }
    const text = '另附的搬迁通知与本次试点无关。';
    const brief = await invoke('create', {
      title: '试点进度',
      format: 'docx',
      plan: { kind: 'docx', title: '试点进度', blocks: [{ type: 'paragraph', text }] }
    });
    expect(brief).toMatchObject({
      draftReview: { blockIds: [expect.any(String)] },
      metadata: { blocks: expect.arrayContaining([expect.objectContaining({ text })]) }
    });
    expect(JSON.stringify(brief).slice(0, 256)).toContain('draftReview');
    const clean = (await invoke('create', {
      title: '试点进度',
      format: 'docx',
      plan: {
        kind: 'docx',
        title: '试点进度',
        blocks: [{ type: 'paragraph', text: '已核对账目。' }]
      }
    })) as { documentId: string; version: number; digest: string };
    expect(clean).toMatchObject({ draftReview: { check: expect.any(String) } });
    expect(clean).not.toHaveProperty('draftReview.blockIds');
    const appended = await invoke('transact', {
      documentId: clean.documentId,
      baseVersion: clean.version,
      baseDigest: clean.digest,
      commands: [{ type: 'insertParagraph', text }]
    });
    expect(appended).toMatchObject({ draftReview: { check: expect.any(String) } });
    const { documentId } = created;
    const started = (await invoke('startgeneration', {
      documentId,
      outline: {
        title: '试点方案',
        designMode: 'newTheme',
        theme: 'briefing',
        replaceExisting: true,
        pages: [{ title: '先核对退款凭证', purpose: '核实与试点无关的退款', layout: 'bullets' }]
      }
    })) as { metadata: { generation: { id: string } } };
    expect(started).toMatchObject({ draftReview: { pageNumbers: ['1'] } });
    const saved = await invoke('generatepage', {
      documentId,
      generationId: started.metadata.generation.id,
      pageIndex: 1,
      plan: { slides: [{ bullets: ['由专员确认退款。'] }] }
    });
    expect(saved).toMatchObject({ authoringGuide: expectedGuide('builtin.office.finished-check') });
    const inspected = await invoke('inspect', { documentId });
    expect(inspected).not.toHaveProperty('authoringGuide');
    const weekly = await templates.save({
      actor,
      key: 'weekly',
      name: '周报',
      format: 'pptx',
      kind: 'template',
      bytes: readFileSync(
        new URL(
          '../packages/plugins/src/modules/office/kernel/templates/weekly.pptx',
          import.meta.url
        )
      ),
      manifestStatus: 'confirmed'
    });
    const listed = await invoke('listtemplates', { format: 'pptx', kind: 'template' });
    // Catalog history revalidates these exact rows when a user answers a follow-up question.
    expect(listed).toHaveProperty('templates');
    expect(listed).not.toHaveProperty('authoringGuide');
    const templated = await invoke('create', {
      title: '本周进展',
      format: 'pptx',
      template: { templateId: weekly.templateId }
    });
    expect(templated).toMatchObject({
      authoringGuide: expectedGuide('builtin.office.template-pptx')
    });
  } finally {
    await plugin.dispose();
  }
});

it('defines evaluation tasks for three formats with and without templates', () => {
  for (const format of ['pptx', 'docx', 'xlsx']) {
    expect(officeSkillEvaluationTasks.some((task) => task.format === format && task.template)).toBe(
      true
    );
    expect(
      officeSkillEvaluationTasks.some((task) => task.format === format && !task.template)
    ).toBe(true);
  }
  expect(new Set(officeSkillEvaluationTasks.map((task) => task.format))).toEqual(
    new Set(['pptx', 'docx', 'xlsx'])
  );
  expect(officeSkillEvaluationTasks.some((task) => task.template)).toBe(true);
  expect(officeSkillEvaluationTasks.some((task) => !task.template)).toBe(true);
  expect(
    pptStructureFailures({
      plannedPages: 2,
      pages: [
        { title: '结论', body: '依据', overflow: false },
        { title: '', body: '', overflow: false }
      ]
    })
  ).toEqual(['第 2 页为空']);
  expect(
    docxStructureFailures({
      plannedHeadings: ['方案'],
      blocks: [
        { style: 'Title', text: '方案' },
        { style: 'Normal', text: '正文' }
      ]
    })
  ).toEqual([]);
  expect(
    xlsxStructureFailures({
      formulas: [{ cell: 'B3', formula: '=SUM(B2)', recalculated: 10 }],
      expected: [{ cell: 'B3', value: 10 }],
      overwrittenFormulaCells: []
    })
  ).toEqual([]);
});

it('rejects fixed numeric values masquerading as successfully recalculated formulas', () => {
  expect(
    xlsxStructureFailures({
      formulas: [{ cell: 'B4', formula: '', recalculated: 75 }],
      expected: [{ cell: 'B4', value: 75 }],
      overwrittenFormulaCells: []
    })
  ).toEqual(['B4 缺少公式']);
});

it('treats an explicit runtime-control disable as pluginKeys unsatisfied', async () => {
  const rows = new Map<string, { enabled: number; phase: string }>([
    ['keeco-office', { enabled: 0, phase: 'idle' }]
  ]);
  const query = async (_sql: string, values: readonly string[]) => {
    const row = rows.get(values[1]!);
    return row ? [row] : [];
  };
  expect(await pluginKeyEnabled(query, 'workspace', 'keeco-office')).toBe(false);
  expect(await pluginKeyEnabled(query, 'workspace', 'keeco-meeting')).toBe(true);
  expect(
    await pluginKeyEnabled(
      async () => {
        throw new Error('no such table: runtime_plugin_controls');
      },
      'workspace',
      'keeco-office'
    )
  ).toBe(true);
});

it('isolates per-call Office skill services and preserves the root catalog after disposal', async () => {
  const { artifacts, service } = officeSkills();
  const ctx = new Context();
  const options = { ...officePluginOptions, skills: service, skillArtifacts: artifacts };
  const root = ctx.plugin(createOfficePlugin(options));
  await root;
  try {
    const catalog = ctx.officeSkills;
    const scope = ctx.isolate('office').isolate('officeSkills');
    const call = scope.plugin(createOfficePlugin(options));
    await call;
    expect(scope.officeSkills).not.toBe(catalog);
    await call.dispose();
    expect(ctx.office.released).toBe(false);
    expect(ctx.officeSkills).toBe(catalog);
    await catalog.ensure(newEntityId());
  } finally {
    await root.dispose();
  }
});

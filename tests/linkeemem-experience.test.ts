import { expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { newEntityId } from '@keeco/ids';
import { experienceActionSchema, experienceSkillBody } from '@keeco/plugins/memory/experience';
import { executeExperienceAction } from '@keeco/plugins/memory/experience-workflow';

it('filters stored experiences by source before paginating and returns only a bounded preview', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE keeco_linkeemem_experiences (id TEXT, title TEXT, content TEXT)');
    const insert = db.prepare('INSERT INTO keeco_linkeemem_experiences VALUES (?, ?, ?)');
    const context = '灯塔交接'.repeat(60);
    const memory = newEntityId();
    insert.run(
      memory,
      '巡灯',
      JSON.stringify({ title: '巡灯', context, procedure: '检查灯芯', sourceMemoryId: 'source-1' })
    );
    for (let i = 0; i < 31; i++) {
      insert.run(
        newEntityId(),
        '交接',
        JSON.stringify({ title: '交接', context: '每日', procedure: '交接记录' })
      );
    }
    const call = async (name: string, args: Record<string, unknown>) => {
      if (name === 'db_list_tables') return { tables: ['keeco_linkeemem_experiences'] };
      if (name !== 'db_query_sql') throw new Error('unexpected tool');
      return { rows: db.prepare(String(args.sql)).all().map(Object.values) };
    };
    const list = (origin: 'manual' | 'memory', before?: string) =>
      executeExperienceAction(call, { action: 'list', origin, ...(before ? { before } : {}) });
    await expect(list('memory')).resolves.toEqual({
      items: [{ id: memory, title: '巡灯', excerpt: context.slice(0, 180), origin: 'memory' }],
      next: null
    });
    const first = await list('manual');
    if (!('next' in first) || !first.next) throw new Error('missing next page');
    expect(first.items).toHaveLength(30);
    await expect(list('manual', first.next)).resolves.toMatchObject({
      items: [{ title: '交接', origin: 'manual' }],
      next: null
    });
  } finally {
    db.close();
  }
});

it('can retry a saved Skill after losing its acknowledgement without overwriting another manifest', async () => {
  const id = newEntityId();
  const experience = {
    title: 'Verify a quotation',
    context: 'When editing an interview',
    procedure: 'Compare the text with the recording.'
  };
  const save = { action: 'saveSkill', id, name: 'verify-quote' } as const;
  let manifest: Record<string, unknown> = { found: false };
  const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'db_list_tables') return { tables: ['keeco_linkeemem_experiences'] };
    if (name === 'db_query_sql') return { rows: [[JSON.stringify(experience)]] };
    if (name === 'skill_get') return manifest;
    if (name === 'skill_upsert') {
      expect(args.overwrite).toBe(false);
      manifest = { found: true, version: '1.0.0', ...args };
      throw new Error('connection closed after saving');
    }
    throw new Error('unexpected tool');
  });
  await expect(executeExperienceAction(call, save)).rejects.toThrow('connection closed');
  await expect(executeExperienceAction(call, save)).resolves.toEqual({ name: save.name });
  await expect(
    executeExperienceAction(call, { action: 'skill', name: save.name })
  ).resolves.toEqual({
    name: save.name,
    version: '1.0.0',
    description: experience.title,
    body: experienceSkillBody(experience),
    experienceId: id
  });
  manifest = { ...manifest, keywords: [] };
  await expect(executeExperienceAction(call, save)).rejects.toMatchObject({
    code: 'skill_name_in_use'
  });
  expect(call.mock.calls.filter(([tool]) => tool === 'skill_upsert')).toHaveLength(1);
  expect(experienceActionSchema.safeParse({ ...save, name: '../existing' }).success).toBe(false);
});

it('recovers an experience saved remotely before the acknowledgement was lost', async () => {
  const id = newEntityId(); // Previously reserved by the host for this request key.
  const experience = {
    title: 'Inspect the lamp',
    context: 'At dusk',
    procedure: 'Check the lens.'
  };
  const command = { action: 'create', id, experience } as const;
  let stored: string | undefined;
  const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'db_list_tables') return { tables: stored ? ['keeco_linkeemem_experiences'] : [] };
    if (name === 'db_import_records') {
      const [record] = args.records as { id: string; content: string }[];
      expect(record!.id).toBe(id);
      stored = record!.content;
      throw new Error('connection lost after commit');
    }
    if (name === 'db_query_sql') return { rows: [[stored]] };
    throw new Error('unexpected tool');
  });
  await expect(executeExperienceAction(call, command)).rejects.toThrow('connection lost');
  await expect(executeExperienceAction(call, command)).resolves.toEqual({ id });
  expect(call.mock.calls.filter(([name]) => name === 'db_import_records')).toHaveLength(1);
  expect(experienceActionSchema.safeParse(command).success).toBe(false);
});

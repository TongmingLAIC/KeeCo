import { z } from 'zod';
import {
  experienceSchema,
  experienceSkillBody,
  type Experience,
  type ExperienceAction,
  type ExperienceDetail,
  type ExperienceList
} from './experience.js';

type LibraryCall = (
  name: string,
  args: Record<string, unknown>
) => Promise<Record<string, unknown>>;
const table = 'keeco_linkeemem_experiences';
const read = ['db_list_tables', 'db_query_sql'];
export const experienceOperations = {
  list: read,
  detail: read,
  create: [...read, 'db_import_records'],
  saveSkill: [...read, 'skill_get', 'skill_upsert'],
  skills: ['skill_list'],
  skill: ['skill_get']
} satisfies Record<ExperienceAction['action'], string[]>;
const skill = z.object({
  name: z.string(),
  description: z.string(),
  version: z.string(),
  keywords: z.array(z.string()).optional()
});
const skillBody = skill.extend({ body: z.string() });
const reference = 'keeco-experience-';
function sourceId(keywords: string[] = []) {
  for (const word of keywords) {
    if (!word.startsWith(reference)) continue;
    const id = z.uuidv7().safeParse(word.slice(reference.length));
    if (id.success) return id.data;
  }
  return null;
}
export class ExperienceError extends Error {
  constructor(
    readonly code: string,
    readonly status: number
  ) {
    super(code);
  }
}
async function tableExists(call: LibraryCall) {
  const result = await call('db_list_tables', {});
  return z.array(z.string()).parse(result.tables).includes(table);
}
// SQL text only includes constants and IDs validated by experienceActionSchema.
async function find(call: LibraryCall, id: string): Promise<ExperienceDetail | null> {
  if (!(await tableExists(call))) return null;
  const result = await call('db_query_sql', {
    sql: 'SELECT content FROM ' + table + " WHERE id = '" + id + "' LIMIT 1"
  });
  const [row] = z.array(z.tuple([z.string()])).parse(result.rows);
  return row ? { id, ...experienceSchema.parse(JSON.parse(row[0])) } : null;
}
async function detail(call: LibraryCall, id: string) {
  const result = await find(call, id);
  if (!result) throw new ExperienceError('experience_not_found', 404);
  return result;
}
export async function executeExperienceAction(
  call: LibraryCall,
  input:
    | Exclude<ExperienceAction, { action: 'create' }>
    | { action: 'create'; id: string; experience: Experience }
) {
  switch (input.action) {
    case 'list': {
      if (!(await tableExists(call))) return { items: [], next: null };
      const memoryOrigin = "content ->> '$.sourceMemoryId' IS NOT NULL";
      const filters: string[] = [];
      if (input.before) filters.push("id < '" + input.before + "'");
      if (input.origin)
        filters.push(input.origin === 'memory' ? memoryOrigin : 'NOT (' + memoryOrigin + ')');
      const sql =
        "SELECT DISTINCT id, title, SUBSTR(content ->> '$.context', 1, 180), " +
        'CASE WHEN ' +
        memoryOrigin +
        " THEN 'memory' ELSE 'manual' END FROM " +
        table +
        (filters.length ? ' WHERE ' + filters.join(' AND ') : '') +
        ' ORDER BY id DESC LIMIT 31';
      const result = await call('db_query_sql', { sql });
      const page = z
        .array(z.tuple([z.uuidv7(), z.string(), z.string(), z.enum(['memory', 'manual'])]))
        .parse(result.rows);
      const items = page
        .slice(0, 30)
        .map(([id, title, excerpt, origin]) => ({ id, title, excerpt, origin }));
      return { items, next: page.length > 30 ? items.at(-1)!.id : null } satisfies ExperienceList;
    }
    case 'detail':
      return detail(call, input.id);
    case 'create': {
      const previous = await find(call, input.id);
      const content = JSON.stringify(input.experience);
      if (previous) {
        const { id, ...stored } = previous;
        if (JSON.stringify(stored) !== content)
          throw new ExperienceError('experience_conflict', 409);
        return { id };
      }
      const result = await call('db_import_records', {
        table,
        if_exists: 'append',
        records: [{ id: input.id, title: input.experience.title, content }]
      });
      const receipt = z
        .array(z.object({ status: z.enum(['stored', 'skipped']) }))
        .length(1)
        .safeParse(result.results);
      if (!receipt.success) throw new ExperienceError('experience_write_failed', 502);
      return { id: input.id };
    }
    case 'skills': {
      const records = z.array(skill).parse((await call('skill_list', {})).items);
      return {
        items: records.map(({ keywords, ...s }) => ({ ...s, experienceId: sourceId(keywords) }))
      };
    }
    case 'skill': {
      const result = await call('skill_get', { name: input.name });
      if (result.found !== true) throw new ExperienceError('skill_not_found', 404);
      const { keywords, ...data } = skillBody.parse(result);
      return { ...data, experienceId: sourceId(keywords) };
    }
    case 'saveSkill': {
      const source = await detail(call, input.id);
      const body = experienceSkillBody(source);
      const matches = async () => {
        const existing = await call('skill_get', { name: input.name });
        if (existing.found === false) return false;
        if (
          existing.found !== true ||
          existing.body !== body ||
          sourceId(skill.parse(existing).keywords) !== source.id
        )
          throw new ExperienceError('skill_name_in_use', 409);
        return true;
      };
      if (!(await matches())) {
        await call('skill_upsert', {
          name: input.name,
          description: source.title,
          body,
          keywords: [reference + source.id],
          overwrite: false
        });
        if (!(await matches())) throw new ExperienceError('experience_write_failed', 502);
      }
      return { name: input.name };
    }
  }
}

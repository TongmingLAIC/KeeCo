import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { z } from 'zod';

/** Load packaged Skill bytes, including after recovery from a retained code
 * archive. Metadata and body share one source with the documentation reader. */
export function loadPackagedSkill(url: URL, name: string) {
  return loadPackagedSkillDocument(url, name).skill;
}

export function loadPackagedSkillDocument(url: URL, name: string) {
  const text = readFileSync(url, 'utf8');
  if (Buffer.byteLength(text) > 64 * 1024) throw new Error('authoring_skill_too_large');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!match) throw new Error('authoring_skill_frontmatter_required');
  const parsed = parseDocument(match[1]!, { uniqueKeys: true });
  if (parsed.errors.length || parsed.warnings.length)
    throw new Error('authoring_skill_metadata_invalid');
  const frontmatter: unknown = parsed.toJS({ maxAliasCount: 0 });
  const metadata = z
    .object({
      name: z.literal(name),
      description: z.string().min(1),
      metadata: z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) })
    })
    .parse(frontmatter);
  return {
    frontmatter,
    skill: {
      name: metadata.name,
      version: metadata.metadata.version,
      instruction: match[2]!.trim()
    }
  };
}

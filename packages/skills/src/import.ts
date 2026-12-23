import { assetLocalization } from '@keeco/contracts';
import { readSkillLocalization } from '@keeco/imports';
import { SkillService } from './service.js';
import { sha256Digest, MAX_SKILL_ENTRY_BYTES } from './manifest.js';
import { SkillError } from './types.js';

export interface SkillImportRequest {
  expectedSourceDigest?: string;
  market?: string;
  owner?: string;
  slug?: string;
  version?: string;
  ref?: string;
}

/** Instruction-only import: imported code is never executed or installed as a tool. */
export class SkillImportService {
  constructor(
    private readonly skills: SkillService,
    private readonly load = loadPublicInstruction
  ) {}

  async preview(tenantId: string, input: SkillImportRequest) {
    const url = sourceUrl(input);
    const instruction = await this.load(url);
    if (!instruction.trim() || Buffer.byteLength(instruction) > MAX_SKILL_ENTRY_BYTES)
      throw new SkillError(
        'invalid_skill',
        'Skill instruction must be nonempty and at most 64 KiB'
      );
    const sourceDigest = sha256Digest(instruction);
    const segments = new URL(url).pathname.split('/').filter(Boolean);
    const owner = segments[0]!;
    const slug = segments[1]!;
    const key = `github.${owner}.${slug}.${sha256Digest(url).slice(7, 19)}`.toLowerCase();
    let existing = null;
    try {
      existing = await this.skills.getSkill(tenantId, { key });
    } catch (error) {
      if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
    }
    return {
      draft: {
        key,
        name: slug,
        ...readSkillLocalization(instruction),
        market: 'github',
        owner,
        slug,
        sourceUrl: url,
        operations: ['execute'],
        instruction,
        sourceDigest,
        review: {
          allowed: true,
          findings: [
            {
              code: 'instruction_only',
              severity: 'info',
              message:
                'Only SKILL.md is imported; scripts and other repository files are not executed or imported.'
            }
          ]
        }
      },
      projectAction: existing ? 'reuse' : 'create',
      revisionAction:
        existing?.latestRevisionId &&
        (await this.skills.getRevision(tenantId, existing.latestRevisionId)).sourceDigest ===
          sourceDigest
          ? 'skip'
          : 'create'
    };
  }

  async import(tenantId: string, actor: string, input: SkillImportRequest) {
    const preview = await this.preview(tenantId, input);
    const { draft } = preview;
    if (
      input.expectedSourceDigest !== undefined &&
      input.expectedSourceDigest !== draft.sourceDigest
    )
      throw new SkillError('skill_conflict', '来源内容已改变，请重新预览后注册。');
    let skill;
    let projectAction = preview.projectAction;
    try {
      skill = await this.skills.getSkill(tenantId, { key: draft.key });
    } catch (error) {
      if (!(error instanceof SkillError) || error.code !== 'skill_not_found') throw error;
      try {
        skill = await this.skills.createSkill({
          tenantId,
          key: draft.key,
          ...assetLocalization(draft),
          name:
            assetLocalization(draft).name ??
            assetLocalization({ name: draft.name }).name ??
            draft.key,
          actor
        });
      } catch (createError) {
        if (!(createError instanceof SkillError) || createError.code !== 'skill_key_conflict')
          throw createError;
        skill = await this.skills.getSkill(tenantId, { key: draft.key });
        projectAction = 'reuse';
      }
    }
    const published = await this.skills.publishRevision({
      tenantId,
      skillId: skill.id,
      actor,
      sourceDigest: draft.sourceDigest,
      importedSource: {
        schemaVersion: 1,
        market: 'github',
        sourceUrl: draft.sourceUrl,
        sourceDigest: draft.sourceDigest
      },
      manifest: {
        instructionTemplate: draft.instruction,
        ...assetLocalization(draft),
        inputSchemaDigest: sha256Digest('{}'),
        outputSchemaDigest: sha256Digest('{}'),
        operations: draft.operations
      }
    });
    return {
      projectId: skill.id,
      revisionId: published.revision.id,
      key: skill.key,
      projectAction,
      revisionAction: published.action === 'skipped' ? 'skip' : 'create',
      manifestDigest: published.revision.manifestDigest,
      sourceDigest: draft.sourceDigest
    };
  }
}

function sourceUrl(input: SkillImportRequest): string {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.values(input).some((value) => value !== undefined && typeof value !== 'string')
  )
    throw new SkillError('invalid_skill', 'Skill source fields must be strings');
  if (input.market && input.market !== 'github')
    throw new SkillError('invalid_skill', 'This skill market adapter is unavailable');
  const shorthand = input.ref && /^[\w.-]+\/[\w.-]+$/.test(input.ref) ? input.ref.split('/') : null;
  const ref =
    (shorthand
      ? `https://raw.githubusercontent.com/${shorthand[0]}/${shorthand[1]}/main/SKILL.md`
      : input.ref) ??
    (input.owner && input.slug
      ? `https://raw.githubusercontent.com/${input.owner}/${input.slug}/${input.version ?? 'main'}/SKILL.md`
      : '');
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    throw new SkillError('invalid_skill', 'A public GitHub SKILL.md URL is required');
  }
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new SkillError('invalid_skill', 'Invalid skill source URL');
  if (url.hostname === 'github.com') {
    const parts = url.pathname.split('/');
    if (parts[3] !== 'blob') throw new SkillError('invalid_skill', 'Use a GitHub file URL');
    parts.splice(3, 1);
    url = new URL(`https://raw.githubusercontent.com${parts.join('/')}`);
  }
  if (
    url.hostname !== 'raw.githubusercontent.com' ||
    !/^\/[\w.-]+\/[\w.-]+\/[\w.-]+\/(?:[\w.-]+\/)*SKILL\.md$/.test(url.pathname)
  )
    throw new SkillError('invalid_skill', 'Only public GitHub SKILL.md sources are supported');
  return url.toString();
}

async function loadPublicInstruction(url: string): Promise<string> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok || !response.body)
    throw new Error(`Skill source unavailable (${response.status})`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.byteLength;
      if (size > MAX_SKILL_ENTRY_BYTES)
        throw new SkillError('invalid_skill', 'Skill instruction exceeds 64 KiB');
      chunks.push(result.value);
    }
  } finally {
    await reader.cancel();
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

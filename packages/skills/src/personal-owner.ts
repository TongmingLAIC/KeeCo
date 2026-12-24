import { isEntityId } from '@keeco/ids';
import { SkillService } from './service.js';
import { SkillError } from './types.js';
import { sha256Digest } from './manifest.js';

/** Authorization is resolved by the host, never from data plugin tool arguments. */
export class PersonalSkillOwner<Request> {
  constructor(
    private readonly service: SkillService,
    private readonly resolve: (
      request: Request,
      write: boolean
    ) => Promise<{ subjectId: string; tenantId: string } | null>
  ) {}
  private async actor(request: Request, write: boolean) {
    const actor = await this.resolve(request, write);
    if (!actor || !isEntityId(actor.subjectId))
      throw new SkillError('skill_not_found', 'Personal method is not accessible');
    return actor;
  }
  async search(request: Request, input: { query: string; offset: number; limit: number }) {
    const actor = await this.actor(request, false);
    const query = input.query.toLocaleLowerCase();
    const skills = (await this.service.listSkills(actor.tenantId)).filter(
      (skill) =>
        skill.createdBy === actor.subjectId &&
        skill.status === 'active' &&
        JSON.stringify([skill.name, skill.description]).toLocaleLowerCase().includes(query)
    );
    const current = await this.actor(request, false);
    if (current.subjectId !== actor.subjectId || current.tenantId !== actor.tenantId)
      throw new SkillError('skill_not_found', 'Personal method is not accessible');
    return {
      items: skills.slice(input.offset, input.offset + input.limit).map((skill) => ({
        skillId: skill.id,
        name: skill.name,
        description: skill.description,
        revisionId: skill.latestRevisionId
      })),
      total: skills.length,
      nextOffset: input.offset + input.limit < skills.length ? input.offset + input.limit : null
    };
  }
  async create(request: Request, input: { name: string; instruction: string; key?: string }) {
    const actor = await this.actor(request, true);
    return this.service.createFromInstruction({
      ...input,
      tenantId: actor.tenantId,
      actor: actor.subjectId
    });
  }
  private async owned(request: Request, id: string, write: boolean) {
    const actor = await this.actor(request, write);
    const skill = await this.service.getSkill(actor.tenantId, { id });
    if (skill.createdBy !== actor.subjectId)
      throw new SkillError('skill_not_found', 'Personal method is not accessible');
    return { actor, skill };
  }
  async update(
    request: Request,
    input: { id: string; expectedRevisionId: string; instruction: string }
  ) {
    const { actor } = await this.owned(request, input.id, true);
    return this.service.publishRevision({
      tenantId: actor.tenantId,
      actor: actor.subjectId,
      skillId: input.id,
      expectedLatestRevisionId: input.expectedRevisionId,
      manifest: {
        instructionTemplate: input.instruction,
        inputSchemaDigest: sha256Digest('{}'),
        outputSchemaDigest: sha256Digest('{}'),
        operations: ['execute']
      }
    });
  }
  async read(request: Request, id: string) {
    const { actor, skill } = await this.owned(request, id, false);
    if (!skill.latestRevisionId)
      throw new SkillError('revision_not_found', 'Method has no published version');
    const result = await this.service.readInstruction(actor.tenantId, skill.latestRevisionId);
    const current = await this.actor(request, false);
    if (current.subjectId !== actor.subjectId || current.tenantId !== actor.tenantId)
      throw new SkillError('skill_not_found', 'Personal method is not accessible');
    return { skill, instruction: result };
  }
}

import type { AssetLocalization } from '@keeco/contracts';
import type {
  AkoActor,
  AkoCandidate,
  AkoReport,
  AkoSuiteInput,
  SkillUpgradeRequest
} from './types.js';
import { AkoError } from './types.js';
import type { SkillsHost } from './plugin.js';

export interface SkillsAdminInvocation {
  actor: AkoActor;
  sessionId: string;
  pinnedSkills: readonly { skillId: string; revisionId: string }[];
  sourceInputSeq?: number;
  answeringInputSeq?: number;
}

export interface SkillsAdminFeedback {
  send(input: {
    sessionId: string;
    content: string;
    actor: AkoActor;
    sourceInputSeq?: number;
    answeringInputSeq?: number;
    upgrade?: SkillUpgradeRequest;
  }): Promise<void>;
}

export function parseSkillUpgradeDecision(
  content: string
): { requestId: string; approved: boolean } | null {
  const match = /^(同意|拒绝)技能升级\s+(sug_[0-9a-f]{32})$/u.exec(content.trim());
  return match ? { requestId: match[2]!, approved: match[1] === '同意' } : null;
}

/** Internal skills-admin tool methods used by a sealed session run. */
export class SkillsAdmin {
  constructor(
    private readonly host: SkillsHost,
    private readonly feedback: SkillsAdminFeedback,
    private readonly authorize: (actor: AkoActor, permission: string) => Promise<boolean>,
    private readonly isSessionOwner: (actor: AkoActor, sessionId: string) => Promise<boolean>
  ) {}

  private async permit(actor: AkoActor, permission: string): Promise<void> {
    if (!(await this.authorize(actor, permission)))
      throw new AkoError('ako_forbidden', 'Skill permission is required');
  }

  private pin(invocation: SkillsAdminInvocation, skillId: string, revisionId: string): void {
    if (
      !invocation.sessionId ||
      !invocation.pinnedSkills.some(
        (skill) => skill.skillId === skillId && skill.revisionId === revisionId
      )
    )
      throw new AkoError('ako_skill_not_pinned', 'Skill revision is not in this session run');
  }

  async listSkills(invocation: SkillsAdminInvocation, limit = 50) {
    await this.permit(invocation.actor, 'workspace.access');
    return this.host.authoring.listSkills(invocation.actor.tenantId, limit);
  }

  async getSkill(invocation: SkillsAdminInvocation, key: { id?: string; key?: string }) {
    await this.permit(invocation.actor, 'workspace.access');
    return this.host.authoring.getSkill(invocation.actor.tenantId, key);
  }

  async createSkill(
    invocation: SkillsAdminInvocation,
    input: AssetLocalization & { key: string; name: string; description?: string }
  ) {
    await this.permit(invocation.actor, 'workspace.content.manage');
    return this.host.authoring.createSkill({
      ...input,
      tenantId: invocation.actor.tenantId,
      actor: invocation.actor.userId
    });
  }

  async updateSkill(
    invocation: SkillsAdminInvocation,
    input: AssetLocalization & { skillId: string; name: string; description?: string }
  ) {
    await this.permit(invocation.actor, 'workspace.content.manage');
    return this.host.authoring.updateProfile({ ...input, tenantId: invocation.actor.tenantId });
  }

  async getDraft(invocation: SkillsAdminInvocation, skillId: string) {
    await this.permit(invocation.actor, 'workspace.access');
    return this.host.authoring.getDraft(
      invocation.actor.tenantId,
      skillId,
      invocation.actor.userId
    );
  }

  async saveDraft(
    invocation: SkillsAdminInvocation,
    input: { skillId: string; sourceRef: string; sourceDigest: string; content: string }
  ) {
    await this.permit(invocation.actor, 'workspace.content.manage');
    return this.host.authoring.putDraft({
      ...input,
      tenantId: invocation.actor.tenantId,
      ownerUserId: invocation.actor.userId
    });
  }

  async getRevision(invocation: SkillsAdminInvocation, revisionId: string) {
    await this.permit(invocation.actor, 'workspace.access');
    return this.host.authoring.getRevision(invocation.actor.tenantId, revisionId);
  }

  async createSuite(
    invocation: SkillsAdminInvocation,
    input: AkoSuiteInput & { skillId: string; baseRevisionId: string }
  ) {
    await this.permit(invocation.actor, 'workspace.content.manage');
    this.pin(invocation, input.skillId, input.baseRevisionId);
    return this.host.enter((service) => service.createSuite(invocation.actor, input));
  }

  async createCandidate(
    invocation: SkillsAdminInvocation,
    input: {
      skillId: string;
      baseRevisionId: string;
      instruction: string;
      parentCandidateId?: string;
    }
  ): Promise<AkoCandidate> {
    await this.permit(invocation.actor, 'workspace.content.manage');
    this.pin(invocation, input.skillId, input.baseRevisionId);
    return this.host.enter((service) => service.createCandidate(invocation.actor, input));
  }

  async getSuite(invocation: SkillsAdminInvocation, suiteId: string) {
    await this.permit(invocation.actor, 'workspace.access');
    return this.host.enter(async (service) => {
      const suite = await service.getSuite(invocation.actor, suiteId);
      if (
        !suite.skillId ||
        !invocation.pinnedSkills.some((skill) => skill.skillId === suite.skillId)
      )
        throw new AkoError('ako_skill_not_pinned', 'Suite Skill is not in this session run');
      return suite;
    });
  }

  async evaluate(
    invocation: SkillsAdminInvocation,
    input: { suiteId: string; candidateId: string; modelIdentifier: string; signal?: AbortSignal }
  ): Promise<AkoReport> {
    await this.permit(invocation.actor, 'workspace.content.manage');
    return this.host.enter(async (service) => {
      const candidate = await service.getCandidate(invocation.actor, input.candidateId);
      this.pin(invocation, candidate.skillId, candidate.baseRevisionId);
      const report = await service.evaluate(invocation.actor, input);
      await this.present(invocation, report);
      return report;
    });
  }

  async optimize(
    invocation: SkillsAdminInvocation,
    input: {
      suiteId: string;
      skillId: string;
      baseRevisionId: string;
      modelIdentifier: string;
      rounds: number;
      parentCandidateId?: string;
      signal?: AbortSignal;
    }
  ): Promise<{
    candidates: AkoCandidate[];
    reports: AkoReport[];
    upgrade: SkillUpgradeRequest | null;
  }> {
    await this.permit(invocation.actor, 'workspace.content.manage');
    this.pin(invocation, input.skillId, input.baseRevisionId);
    return this.host.enter(async (service) => {
      const result = await service.optimize(invocation.actor, input);
      const last = result.reports.at(-1);
      const upgrade = last?.eligible
        ? await service.requestUpgrade(
            invocation.actor,
            invocation.sessionId,
            last.id,
            invocation.sourceInputSeq,
            invocation.answeringInputSeq
          )
        : null;
      if (last) await this.present(invocation, last, upgrade);
      return { ...result, upgrade };
    });
  }

  async getReport(invocation: SkillsAdminInvocation, reportId: string): Promise<AkoReport> {
    await this.permit(invocation.actor, 'workspace.access');
    return this.host.enter(async (service) => {
      const report = await service.getReport(invocation.actor, reportId);
      const candidate = await service.getCandidate(invocation.actor, report.candidateId);
      this.pin(invocation, candidate.skillId, candidate.baseRevisionId);
      return report;
    });
  }

  async getCandidate(
    invocation: SkillsAdminInvocation,
    candidateId: string
  ): Promise<AkoCandidate> {
    await this.permit(invocation.actor, 'workspace.access');
    return this.host.enter(async (service) => {
      const candidate = await service.getCandidate(invocation.actor, candidateId);
      this.pin(invocation, candidate.skillId, candidate.baseRevisionId);
      return candidate;
    });
  }

  async listReports(invocation: SkillsAdminInvocation, candidateId: string): Promise<AkoReport[]> {
    await this.permit(invocation.actor, 'workspace.access');
    return this.host.enter(async (service) => {
      const candidate = await service.getCandidate(invocation.actor, candidateId);
      this.pin(invocation, candidate.skillId, candidate.baseRevisionId);
      return service.listReports(invocation.actor, candidateId);
    });
  }

  async requestUpgrade(
    invocation: SkillsAdminInvocation,
    reportId: string
  ): Promise<SkillUpgradeRequest> {
    await this.permit(invocation.actor, 'workspace.content.manage');
    return this.host.enter(async (service) => {
      const report = await service.getReport(invocation.actor, reportId);
      const candidate = await service.getCandidate(invocation.actor, report.candidateId);
      this.pin(invocation, candidate.skillId, candidate.baseRevisionId);
      const upgrade = await service.requestUpgrade(
        invocation.actor,
        invocation.sessionId,
        reportId,
        invocation.sourceInputSeq,
        invocation.answeringInputSeq
      );
      await this.present(invocation, report, upgrade);
      return upgrade;
    });
  }

  async decideFromHumanMessage(input: {
    actor: AkoActor;
    sessionId: string;
    content: string;
  }): Promise<SkillUpgradeRequest | null> {
    const decision = parseSkillUpgradeDecision(input.content);
    if (!decision) return null;
    await this.permit(input.actor, 'workspace.content.manage');
    if (!(await this.isSessionOwner(input.actor, input.sessionId)))
      throw new AkoError('ako_upgrade_forbidden', 'Session owner is required');
    const result = await this.host.enter((service) =>
      service.decideUpgrade(input.actor, input.sessionId, decision.requestId, decision.approved)
    );
    await this.feedback.send({
      sessionId: input.sessionId,
      actor: input.actor,
      ...(result.sourceInputSeq ? { sourceInputSeq: result.sourceInputSeq } : {}),
      ...(result.answeringInputSeq ? { answeringInputSeq: result.answeringInputSeq } : {}),
      upgrade: result,
      content:
        result.status === 'published'
          ? `技能升级已获用户授权并发布，新修订：${result.revisionId}。在途运行仍使用原封存修订。`
          : result.status === 'rejected'
            ? '用户已拒绝本次技能升级；候选和评测报告保留供以后查看。'
            : '技能升级授权已记录，发布仍在处理中；可稍后在本会话中重试同一决定。'
    });
    return result;
  }

  private async present(
    invocation: SkillsAdminInvocation,
    report: AkoReport,
    upgrade: SkillUpgradeRequest | null = null
  ): Promise<void> {
    const candidate = await this.host.service.getCandidate(invocation.actor, report.candidateId);
    const percent = (value: number) => `${Math.round(value * 100)}%`;
    const outcome = report.eligible ? '达到评测门槛' : `未通过：${report.reasonCodes.join('、')}`;
    await this.feedback.send({
      sessionId: invocation.sessionId,
      actor: invocation.actor,
      ...(invocation.sourceInputSeq ? { sourceInputSeq: invocation.sourceInputSeq } : {}),
      ...(invocation.answeringInputSeq ? { answeringInputSeq: invocation.answeringInputSeq } : {}),
      content: [
        `技能优化评测 ${outcome}。`,
        `训练集：${percent(report.train.baseline)} → ${percent(report.train.candidate)}；留出集：${percent(report.holdout.baseline)} → ${percent(report.holdout.candidate)}。`,
        `候选摘要：${candidate.instructionDigest}；报告：${report.id}；候选 token：${report.candidateTokens}，耗时：${report.candidateLatencyMs}ms。`,
        '完整候选指令将按顺序发送，供用户审阅。'
      ].join('\n')
    });
    const chunkSize = 8000;
    const chunkCount = Math.ceil(candidate.instruction.length / chunkSize);
    for (let index = 0; index < chunkCount; index += 1) {
      await this.feedback.send({
        sessionId: invocation.sessionId,
        actor: invocation.actor,
        ...(invocation.sourceInputSeq ? { sourceInputSeq: invocation.sourceInputSeq } : {}),
        ...(invocation.answeringInputSeq
          ? { answeringInputSeq: invocation.answeringInputSeq }
          : {}),
        content: `候选指令 ${candidate.id}（${index + 1}/${chunkCount}，摘要 ${candidate.instructionDigest}）：\n${candidate.instruction.slice(index * chunkSize, (index + 1) * chunkSize)}`
      });
    }
    if (upgrade)
      await this.feedback.send({
        sessionId: invocation.sessionId,
        actor: invocation.actor,
        ...(invocation.sourceInputSeq ? { sourceInputSeq: invocation.sourceInputSeq } : {}),
        ...(invocation.answeringInputSeq
          ? { answeringInputSeq: invocation.answeringInputSeq }
          : {}),
        upgrade,
        content:
          '候选指令已完整展示。请由会话所有者在下方确认或拒绝发布；未确认不会发布，在途运行保留原修订。'
      });
  }
}

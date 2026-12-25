import { automationQuietHoursSchema } from '@keeco/automation/contracts';
import { createHash } from 'node:crypto';
import { AutomationError, type AutomationHost, type TaskCommand } from '@keeco/automation';
import type { InstalledSkillEntry } from '@keeco/contracts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { personalDataOwnerId } from '@keeco/identity';
import type { HostPrincipal } from './host.js';
import { z } from 'zod';
import {
  canonicalizeSpec,
  type AgentAdmissionService,
  type AgentAuthoringService,
  type AgentLifecycleService,
  type AgentSpec,
  type NativeAgentBuildService
} from '@keeco/agent-platform';
import { SessionError, type SessionStore } from '@keeco/session';
import { SkillError, upsertInstructionSkill, type SkillService } from '@keeco/skills';
import type {
  ResidentAgent,
  ResidentAgentOwner,
  ResidentAgentStore
} from './resident-agent-store.js';

export interface ResidentAgentPackage {
  key: string;
  version: string;
  name: string;
  spec: AgentSpec;
  skills: readonly { name: string; title: string; description: string; instruction: string }[];
  defaultTasks?: (resident: ResidentAgent) => TaskCommand[];
  retiredTasks?: (resident: ResidentAgent) => string[];
  previousHome?: (owner: ResidentAgentOwner) => Promise<string | null>;
}

type LookupOwner = (tenantId: string, userId: string) => Promise<ResidentAgentOwner | null>;

export class ResidentAgents {
  private readonly pending = new Map<string, Promise<ResidentAgent>>();

  constructor(
    private readonly options: {
      store: ResidentAgentStore;
      sessions: Pick<SessionStore, 'getSession' | 'renameSession'>;
      lookupOwner: LookupOwner;
      packages: readonly ResidentAgentPackage[];
      platform: {
        authoring: AgentAuthoringService;
        lifecycle: AgentLifecycleService;
        builder: NativeAgentBuildService;
        admission: AgentAdmissionService;
        skills: SkillService;
      };
      workspaceId: string;
      automation?: () => AutomationHost | null;
    }
  ) {}

  private async currentOwner(owner: ResidentAgentOwner) {
    const current = await this.options.lookupOwner(owner.tenantId, owner.userId);
    if (current?.ownerId !== owner.ownerId)
      throw new SessionError('permission_denied', '无法确认常驻智能体所属账号。');
    return current;
  }

  async defaultAgent(tenantId: string, sessionId: string, userId: string) {
    const resident = await this.options.store.byHome(tenantId, sessionId);
    if (!resident) return null;
    const owner = await this.options.lookupOwner(tenantId, userId);
    if (resident.ownerId !== owner?.ownerId || resident.ownerUserId !== userId)
      throw new SessionError('permission_denied', '无权使用这个会话的常驻智能体。');
    return { agentId: resident.agentId, agentInstallationId: resident.installationId };
  }

  async installedSkills(actor: {
    tenantId: string;
    userId: string;
  }): Promise<InstalledSkillEntry[]> {
    const owner = await this.options.lookupOwner(actor.tenantId, actor.userId);
    if (!owner) return [];
    const entries: InstalledSkillEntry[] = [];
    for (const pkg of this.options.packages) {
      const resident = await this.options.store.get(owner, pkg.key);
      if (resident?.ownerUserId !== actor.userId || resident.packageVersion !== pkg.version)
        continue;
      for (const skill of pkg.skills) {
        const stored = await this.options.platform.skills
          .getSkill(actor.tenantId, { key: 'builtin.' + pkg.key + '.' + skill.name })
          .catch((error: unknown) => {
            if (error instanceof SkillError && error.code === 'skill_not_found') return null;
            throw error;
          });
        if (
          !stored?.latestRevisionId ||
          stored.createdBy !== 'system:resident-agent:' + pkg.key ||
          stored.status !== 'active' ||
          stored.latestRevisionStatus !== 'ready' ||
          stored.latestRevisionRevoked
        )
          continue;
        entries.push({
          name: skill.title,
          description: skill.description,
          origin: 'builtin',
          skillId: stored.id,
          state: 'active',
          invocationName: skill.name,
          source: {
            kind: 'builtin',
            packageKey: pkg.key,
            memberKey: 'skill:' + skill.name,
            slug: skill.name,
            publisher: { name: 'KeeCo' }
          },
          versions: [
            {
              label: pkg.version,
              selections: [{ skillId: stored.id, revisionId: stored.latestRevisionId }]
            }
          ]
        });
      }
    }
    return entries;
  }

  async ensure(owner: ResidentAgentOwner, key: string): Promise<ResidentAgent | null> {
    const pkg = this.options.packages.find((entry) => entry.key === key);
    if (!pkg) return null;
    await this.currentOwner(owner);
    const current = await this.options.store.get(owner, key);
    if (current?.ownerUserId !== undefined && current.ownerUserId !== owner.userId)
      throw new SessionError('permission_denied', '常驻智能体的会话成员授权已变化。');
    if (current?.packageVersion === pkg.version) return current;
    const digest = createHash('sha256')
      .update(JSON.stringify([owner.ownerId, key]))
      .digest('hex');
    const identity = `${owner.tenantId}:${digest}`;
    const pending = this.pending.get(identity);
    if (pending) return pending;
    const work = this.install(owner, pkg, current, 'resident-agent:' + digest).finally(() =>
      this.pending.delete(identity)
    );
    this.pending.set(identity, work);
    return work;
  }

  private async install(
    owner: ResidentAgentOwner,
    pkg: ResidentAgentPackage,
    current: ResidentAgent | null,
    creationKey: string
  ) {
    const { authoring, lifecycle, builder, admission, skills } = this.options.platform;
    const { tenantId, userId, ownerId } = owner;
    const actor = { tenantId, userId };
    const authored = { tenantId, actor: userId };
    const existing = current
      ? await authoring.getAgent(tenantId, current.agentId)
      : await authoring.findAgentByCreationKey(tenantId, creationKey);
    const agent =
      existing ??
      (
        await authoring.createAgent({
          ...authored,
          name: pkg.name,
          spec: pkg.spec,
          idempotencyKey: creationKey
        })
      ).agent;
    if (agent.createdBy !== userId) throw new Error('resident_agent_installation_owner_mismatch');
    if (agent.name !== pkg.name) {
      // The home session follows the package name unless its owner chose another title.
      const home = current
        ? await this.options.sessions.getSession(current, current.homeSessionId)
        : null;
      if (current && home?.title === agent.name) {
        const renamed = await this.options.sessions.renameSession(
          current,
          home.id,
          pkg.name,
          home.revision,
          new Date(),
          'auto'
        );
        if (renamed.outcome !== 'renamed') throw new Error('resident_agent_home_changed');
      }
      await authoring.renameAgent({ ...authored, agentId: agent.id, name: pkg.name });
    }

    let draft = await authoring.getDraft(tenantId, agent.id);
    const digest = canonicalizeSpec(pkg.spec).digest;
    if (draft.digest !== digest)
      draft = await authoring.updateDraft({
        ...authored,
        agentId: agent.id,
        expectedVersion: draft.version,
        spec: pkg.spec
      });
    const { run } = await builder.construct(actor, {
      agentId: agent.id,
      expectedDraftVersion: draft.version,
      idempotencyKey: `${creationKey}:${digest}`
    });
    if (run.status !== 'succeeded' || !run.candidateId)
      throw new Error('resident_agent_construction_failed');
    const target = { agentId: agent.id, candidateId: run.candidateId };
    const status = await lifecycle.admissionStatus(tenantId, run.candidateId);
    const previous =
      status === 'approved' &&
      (await authoring.listRevisions(tenantId, agent.id, { limit: 200 })).find(
        (revision) => revision.candidateId === run.candidateId
      );
    const admissionResult = previous ? null : await admission.requestAdmission(actor, target);
    const revision = previous || admissionResult?.revision;
    if (!revision)
      throw new Error(
        'resident_agent_admission_failed:' + (admissionResult?.decision.reasonCodes.join(',') ?? '')
      );

    for (const skill of pkg.skills) {
      try {
        await upsertInstructionSkill(skills, {
          ...skill,
          tenantId,
          actor: 'system:resident-agent:' + pkg.key,
          key: 'builtin.' + pkg.key + '.' + skill.name
        });
      } catch (error) {
        if (!(error instanceof SkillError) || error.code !== 'skill_key_conflict') throw error;
      }
    }

    await this.currentOwner(owner);
    const { installation } = await lifecycle.activateForPersonalUse({
      ...authored,
      agentId: agent.id,
      revisionId: revision.id
    });
    const legacyHome = current ? null : await pkg.previousHome?.(owner);
    return this.options.store.install({
      tenantId,
      ownerId,
      ownerUserId: userId,
      agentId: agent.id,
      installationId: installation.id,
      existingSessionId: legacyHome ?? undefined,
      packageKey: pkg.key,
      packageVersion: pkg.version,
      workspaceId: this.options.workspaceId,
      title: pkg.name
    });
  }

  async setStatus(
    owner: ResidentAgentOwner,
    resident: ResidentAgent,
    status: ResidentAgent['status']
  ) {
    await this.currentOwner(owner);
    await this.options.store.setStatus(owner, resident.id, status);
    return { ...resident, status };
  }

  async setQuietHours(
    owner: ResidentAgentOwner,
    resident: ResidentAgent,
    hours: z.infer<typeof automationQuietHoursSchema> | null
  ) {
    await this.currentOwner(owner);
    const quietHours = hours ? JSON.stringify(hours) : null;
    await this.options.store.setQuietHours(owner, resident.id, quietHours);
    return { ...resident, quietHours };
  }

  private async provisionTasks(resident: ResidentAgent, pkg: ResidentAgentPackage) {
    const service = this.options.automation?.();
    if (!service || !pkg.defaultTasks) return;
    const actor = { tenantId: resident.tenantId, userId: resident.ownerUserId };
    for (const key of pkg.retiredTasks?.(resident) ?? []) {
      const task = await service.findWrite(actor, key).catch((error: unknown) => {
        if (error instanceof AutomationError && error.status === 404) return null;
        throw error;
      });
      if (task) await service.delete(actor, task.id);
    }
    for (const task of pkg.defaultTasks(resident)) await service.provisionOwnerReview(actor, task);
  }

  async publicView(resident: ResidentAgent) {
    const session = await this.options.sessions.getSession(resident, resident.homeSessionId);
    const installed = await this.options.platform.lifecycle.resolveInstalledConfig({
      tenantId: resident.tenantId,
      agentId: resident.agentId,
      personalUseBy: resident.ownerUserId
    });
    if (!session || installed.installation.id !== resident.installationId)
      throw new Error('resident_agent_installation_unavailable');
    const spec = installed.canonicalSpec;
    const pkg = this.options.packages.find((entry) => entry.key === resident.packageKey);
    if (pkg) await this.provisionTasks(resident, pkg);
    const actor = { tenantId: resident.tenantId, userId: resident.ownerUserId };
    const service = this.options.automation?.();
    const attention =
      (await service?.list(actor, 100, true, {
        agentId: resident.agentId,
        targetSessionId: resident.homeSessionId
      })) ?? [];
    return {
      id: resident.id,
      homeSessionId: resident.homeSessionId,
      agentId: resident.agentId,
      installationId: resident.installationId,
      version: resident.packageVersion,
      status: resident.status,
      quietHours: resident.quietHours
        ? automationQuietHoursSchema.parse(JSON.parse(resident.quietHours))
        : null,
      attention: attention.map((task) => ({
        id: task.id,
        name: task.name,
        enabled: task.enabled,
        definitionDigest: task.definitionDigest,
        reviewMode: task.reviewMode,
        budget: task.budget,
        schedule: task.schedule
      })),
      greeting: spec.conversation?.greeting ?? '',
      instructions: spec.instructions.system,
      skills: pkg?.version === resident.packageVersion ? pkg.skills : []
    };
  }
}

/** A resident agent belongs to its human's personal-data owner. */
export function residentOwnerOf(principal: HostPrincipal | null): ResidentAgentOwner | null {
  return principal
    ? {
        tenantId: principal.tenantId,
        userId: principal.userId,
        ownerId: personalDataOwnerId(principal)
      }
    : null;
}

export function registerResidentAgentRoutes(
  app: FastifyInstance,
  agents: ResidentAgents,
  ownerForRequest: (request: FastifyRequest) => ResidentAgentOwner | null
) {
  const path = '/api/v1/resident-agents/:key';
  const settings = z.union([
    z.strictObject({ status: z.enum(['active', 'paused']) }),
    z.strictObject({ quietHours: automationQuietHoursSchema.nullable() })
  ]);
  for (const method of ['GET', 'PATCH'] as const) {
    app.route({
      method,
      url: path,
      async handler(request, reply) {
        const owner = ownerForRequest(request);
        if (!owner) return reply.code(401).send({ error: { code: 'authentication_required' } });
        const { key } = request.params as { key: string };
        const desired = method === 'PATCH' ? settings.safeParse(request.body) : null;
        if (desired && !desired.success)
          return reply.code(400).send({ error: { code: 'resident_agent_invalid_status' } });
        try {
          const resident = await agents.ensure(owner, key);
          if (!resident)
            return reply.code(404).send({ error: { code: 'resident_agent_not_found' } });
          const updated = !desired
            ? resident
            : 'status' in desired.data
              ? await agents.setStatus(owner, resident, desired.data.status)
              : await agents.setQuietHours(owner, resident, desired.data.quietHours);
          return await agents.publicView(updated);
        } catch (error) {
          if (error instanceof SessionError && error.code === 'permission_denied')
            return reply.code(403).send({ error: { code: error.code, message: error.message } });
          request.log.error({ err: error }, 'Resident Agent unavailable');
          return reply.code(503).send({
            error: { code: 'resident_agent_unavailable', message: '常驻智能体暂时不可用，请重试。' }
          });
        }
      }
    });
  }
}

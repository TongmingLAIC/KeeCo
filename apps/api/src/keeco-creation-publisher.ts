import {
  assetLocalization,
  isStandardSkillKey,
  localizedAssetField,
  releasePluginDeclaration,
  type KeeCoCreationKind
} from '@keeco/contracts';
import { creatorDigest } from '@keeco/creator-runtime';
import { compileGraphSource } from '@keeco/agent-runtime/graph';
import { assertSupportedJsonSchema } from '@keeco/harness/runtime/tools';
import type { ArtifactService } from '@keeco/artifacts';
import type { StandardPluginService } from '@keeco/plugin-platform';
import {
  canonicalizeSpec,
  canonicalizeWorkflowSpec,
  isGraphAgentSpec,
  isGraphWorkflowSpec,
  parseAgentSpec,
  parseWorkflowSpec,
  NATIVE_ARTIFACT_DEPENDENCY
} from '@keeco/agent-platform';
import {
  canonicalSkillManifest,
  sha256Digest,
  type SkillManifest,
  type SkillService
} from '@keeco/skills';
import type { openLocalAgents } from './local-agents.js';
import type { CreationPublisher } from './keeco-creation.js';
import { nativeCreationFiles } from './keeco-creation-candidate.js';

const changed = () => Error('发布基线已变化，请重新审阅或从最新版本开始。');

export function keecoCreationPublisher(options: {
  skills: SkillService;
  agents: Awaited<ReturnType<typeof openLocalAgents>>;
  plugins(): StandardPluginService;
  artifacts: Pick<ArtifactService, 'open'>;
  workspaceId: string;
}): CreationPublisher {
  const { skills, agents } = options;
  const asStandard = ({ tenantId, userId }: { tenantId: string; userId: string }) => ({
    tenantId,
    subjectId: userId,
    subjectKind: 'user' as const
  });

  async function fingerprint(
    actor: Parameters<CreationPublisher['fingerprint']>[0],
    kind: KeeCoCreationKind,
    target: { resourceId: string; revisionId: string }
  ) {
    const { tenantId, userId } = actor;
    if (kind === 'Plugin') {
      const head = (await options.plugins().listRevisions(asStandard(actor))).find(
        (release) => release.packageKey === target.resourceId
      );
      if (!head || head.packageId !== target.revisionId) throw changed();
      return head.digest;
    }
    if (kind === 'Skill') {
      const skill = await skills.getSkill(tenantId, { id: target.resourceId });
      if (
        skill.createdBy !== userId ||
        isStandardSkillKey(skill.key) ||
        skill.status !== 'active' ||
        skill.latestRevisionId !== target.revisionId
      )
        throw changed();
      return String(skill.latestRevisionId);
    }
    if (kind === 'Agent') {
      const agent = await agents.authoring.getAgent(tenantId, target.resourceId);
      const [latest] = await agents.authoring.listRevisions(tenantId, agent.id, { limit: 1 });
      if (agent.createdBy !== userId || latest?.id !== target.revisionId) throw changed();
      const draft = await agents.authoring.getDraft(tenantId, agent.id);
      return `${draft.version}:${draft.digest}`;
    }
    const workflow = await agents.workflows.getWorkflow(tenantId, target.resourceId);
    const [latest] = await agents.workflowLifecycle.listReleases(tenantId, workflow.id);
    if (workflow.createdBy !== userId || latest?.id !== target.revisionId) throw changed();
    const draft = await agents.workflows.getDraft(tenantId, workflow.id);
    return `${draft.version}:${draft.digest}`;
  }

  return {
    async sources(actor, kind) {
      const { tenantId, userId } = actor;
      if (kind === 'Plugin') {
        const subject = asStandard(actor);
        if (
          !(await options
            .plugins()
            .isCatalogOwner(subject, { kind: 'local-owner', id: actor.ownerId }))
        )
          return [];
        const heads = new Map<
          string,
          Awaited<ReturnType<StandardPluginService['listRevisions']>>[number]
        >();
        for (const revision of await options.plugins().listRevisions(subject))
          if (!heads.has(revision.packageKey)) heads.set(revision.packageKey, revision);
        return [...heads.values()]
          .filter(
            (revision) =>
              revision.assets.some((asset) => asset.path === 'keeco.yaml') &&
              (!revision.manifestIndex || revision.manifestIndex.root.startsWith('Plugin/')) &&
              revision.assets.length <= 64 &&
              revision.assets.reduce((sum, asset) => sum + asset.sizeBytes, 0) <= 750_000
          )
          .map((revision) => ({
            kind,
            resourceId: revision.packageKey,
            revisionId: revision.packageId,
            title:
              localizedAssetField(revision.originalManifest, 'name', 'zh-CN') || revision.packageKey
          }));
      }
      if (kind === 'Skill')
        return (await skills.listSkills(tenantId, 200))
          .filter(
            (skill) =>
              skill.createdBy === userId &&
              !isStandardSkillKey(skill.key) &&
              skill.status === 'active' &&
              skill.latestRevisionId &&
              skill.latestRevisionStatus === 'ready' &&
              !skill.latestRevisionRevoked
          )
          .map((skill) => ({
            kind,
            resourceId: skill.id,
            revisionId: skill.latestRevisionId!,
            title: localizedAssetField(skill, 'name', 'zh-CN')
          }));
      if (kind === 'Agent') {
        const owned = await agents.authoring.listAgents(tenantId, {
          createdBy: userId,
          limit: 100
        });
        return (
          await Promise.all(
            owned.map(async (agent) => {
              const [revision] = await agents.authoring.listRevisions(tenantId, agent.id, {
                limit: 1
              });
              return revision
                ? [{ kind, resourceId: agent.id, revisionId: revision.id, title: agent.name }]
                : [];
            })
          )
        ).flat();
      }
      const owned = (await agents.workflows.listWorkflows(tenantId, { limit: 200 })).filter(
        (row) => row.createdBy === userId
      );
      return (
        await Promise.all(
          owned.map(async (workflow) => {
            const [release] = await agents.workflowLifecycle.listReleases(tenantId, workflow.id);
            return release
              ? [{ kind, resourceId: workflow.id, revisionId: release.id, title: workflow.name }]
              : [];
          })
        )
      ).flat();
    },
    async source(actor, source) {
      const { tenantId } = actor;
      await fingerprint(actor, source.kind, source);
      if (source.kind === 'Plugin') {
        const subject = asStandard(actor);
        const service = options.plugins();
        await service.assertAction(subject, 'read', {
          packageId: source.revisionId,
          packageKey: source.resourceId
        });
        const release = (await service.listRevisions(subject)).find(
          (revision) => revision.packageId === source.revisionId
        )!;
        if (
          !release.assets.some((asset) => asset.path === 'keeco.yaml') ||
          release.assets.length > 64 ||
          release.assets.reduce((sum, asset) => sum + asset.sizeBytes, 0) > 750_000
        )
          throw Error('请选择包含 keeco.yaml 的文本插件发行包。');
        return Promise.all(
          release.assets
            .filter((asset) => asset.path !== 'keeco.v1alpha1.generated.patch.json')
            .map(async (asset) => {
              const { record, stream } = await options.artifacts.open(tenantId, asset.artifactId);
              if (record.digest !== asset.digest || record.sizeBytes !== asset.sizeBytes)
                throw changed();
              const chunks: Uint8Array[] = [];
              for await (const chunk of stream) chunks.push(chunk);
              return {
                path: asset.path,
                text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
              };
            })
        );
      }
      if (source.kind === 'Skill') {
        const skill = await skills.getSkill(tenantId, { id: source.resourceId });
        const revision = await skills.getRevision(tenantId, source.revisionId);
        const definition = (revision.manifest as SkillManifest | null)?.instructionTemplate;
        if (
          !definition ||
          revision.revoked ||
          revision.status !== 'ready' ||
          revision.externalSource
        )
          throw Error('请选择有可编辑指令的个人技能版本。');
        return nativeCreationFiles({
          kind: source.kind,
          id: skill.id,
          key: skill.key,
          name: localizedAssetField(skill, 'name', 'zh-CN'),
          description: localizedAssetField(skill, 'description', 'zh-CN'),
          version: `1.0.${revision.revisionNumber}`,
          definition
        });
      }
      if (source.kind === 'Agent') {
        const revision = (
          await agents.authoring.listRevisions(tenantId, source.resourceId, { limit: 1 })
        )[0];
        if (revision?.id !== source.revisionId) throw changed();
        const definition = structuredClone(revision.canonicalSpec);
        definition.dependencyRequirements = definition.dependencyRequirements.filter(
          (dependency) => dependency.id !== NATIVE_ARTIFACT_DEPENDENCY
        );
        return nativeCreationFiles({
          kind: source.kind,
          id: source.resourceId,
          key: definition.metadata.key,
          name: localizedAssetField(definition.metadata, 'name', 'zh-CN'),
          description: localizedAssetField(definition.metadata, 'description', 'zh-CN'),
          version: '1.0.0',
          definition
        });
      }
      const [release] = await agents.workflowLifecycle.listReleases(tenantId, source.resourceId);
      if (release?.id !== source.revisionId) throw changed();
      const revision = await agents.workflows.getRevision(tenantId, release.revisionId);
      const definition = revision.canonicalSpec;
      return nativeCreationFiles({
        kind: source.kind,
        id: source.resourceId,
        key: definition.metadata.key,
        name: localizedAssetField(definition.metadata, 'name', 'zh-CN'),
        description: localizedAssetField(definition.metadata, 'description', 'zh-CN'),
        version: '1.0.0',
        definition
      });
    },
    fingerprint,
    validate(candidate) {
      const { asset, resource } = candidate.root;
      // Use the publication compiler before review for every graph, including bundled members.
      for (const part of candidate.assembly.parts.values()) {
        if (!('definition' in part.asset)) continue;
        const spec =
          part.asset.kind === 'Agent'
            ? parseAgentSpec(part.asset.definition)
            : part.asset.kind === 'Workflow'
              ? parseWorkflowSpec(part.asset.definition)
              : null;
        if (!isGraphAgentSpec(spec) && !isGraphWorkflowSpec(spec)) continue;
        const compiled = compileGraphSource(spec);
        if (!compiled.ok)
          throw Error(
            compiled.diagnostics
              .map(
                ({ path, message }) =>
                  `${part.resource.kind}/${part.resource.metadata.name}${path}: ${message}`
              )
              .join('; ')
          );
      }
      if (candidate.kind === 'Plugin') {
        for (const operation of releasePluginDeclaration(candidate.supply)?.capabilities ?? []) {
          if (operation.kind !== 'tool') continue;
          try {
            assertSupportedJsonSchema(operation.output);
          } catch (error) {
            throw new Error(`操作 ${operation.id} 的 output：${(error as Error).message}`, {
              cause: error
            });
          }
        }
        return;
      }
      if (
        candidate.assembly.parts.size !== 1 ||
        candidate.dependencies.length ||
        candidate.root.uses.length
      )
        throw Error('带随包成员或声明依赖的组合，请以 Plugin 为根资源发布。');
      if (
        'path' in asset &&
        candidate.files.some((file) => file.path !== 'keeco.yaml' && file.path !== asset.path)
      )
        throw Error('此发布类型只接纳清单和资源定义。其他配套文件请通过 Plugin 发行。');
      if (asset.kind === 'Skill' && !asset.skill.body.trim()) throw Error('技能正文不能为空。');
      if (asset.kind === 'Workflow') canonicalizeWorkflowSpec(parseWorkflowSpec(asset.definition));
      if (asset.kind === 'Agent') {
        if (!('definition' in asset)) throw Error('请选择带 agent.json 定义的智能体。');
        canonicalizeSpec(parseAgentSpec(asset.definition));
      }
      if (
        'definition' in asset &&
        resource.metadata.title &&
        localizedAssetField(asset.definition.metadata, 'name', 'zh-CN') !== candidate.title
      )
        throw Error('keeco.yaml 的标题必须与资源定义的名称一致。');
    },
    async publish({ actor, candidate, id, baseline, fingerprint: reviewed }) {
      const { userId, tenantId } = actor;
      const who = { tenantId, actor: userId };
      const { asset, display } = candidate.root;
      const key = `keeco-creation:${id}`;
      if (asset.kind === 'Plugin') {
        const revision = await options
          .plugins()
          .importPackage(asStandard(actor), candidate.supply, key, reviewed, {
            kind: 'local-owner',
            id: actor.ownerId
          });
        return { resourceId: revision.packageKey, revisionId: revision.packageId };
      }
      if (asset.kind === 'Skill') {
        const instruction = asset.skill.body;
        const metadata = {
          ...assetLocalization(display),
          name: candidate.title,
          description: localizedAssetField(display, 'description', 'zh-CN')
        };
        if (!baseline) {
          const skill = await skills.createFromInstruction({
            ...who,
            key: `creation.${id}`,
            ...metadata,
            instruction
          });
          return { resourceId: skill.id, revisionId: skill.latestRevisionId! };
        }
        const skill = await skills.getSkill(tenantId, { id: baseline.resourceId });
        if (
          skill.createdBy !== userId ||
          isStandardSkillKey(skill.key) ||
          skill.status !== 'active'
        )
          throw changed();
        const baselineRevision = await skills.getRevision(tenantId, baseline.revisionId);
        const previousManifest = baselineRevision.manifest as SkillManifest | null;
        if (
          !previousManifest?.instructionTemplate ||
          baselineRevision.skillId !== skill.id ||
          baselineRevision.revoked ||
          baselineRevision.externalSource
        )
          throw changed();
        const manifest = canonicalSkillManifest({
          ...previousManifest,
          ...metadata,
          instructionTemplate: instruction
        });
        if (
          skill.latestRevisionId !== reviewed &&
          skill.latestRevisionDigest === manifest.digest &&
          skill.latestRevisionStatus === 'ready' &&
          !skill.latestRevisionRevoked
        )
          return { resourceId: skill.id, revisionId: skill.latestRevisionId! };
        if (skill.latestRevisionId !== reviewed) throw changed();
        const { revision } = await skills.publishRevision({
          ...who,
          skillId: skill.id,
          manifest: manifest.manifest,
          sourceDigest: sha256Digest(instruction),
          expectedLatestRevisionId: reviewed
        });
        return { resourceId: skill.id, revisionId: revision.id };
      }
      if (asset.kind === 'Agent' && 'definition' in asset) {
        const spec = parseAgentSpec(asset.definition);
        const expected = canonicalizeSpec(spec).digest;
        const agent = baseline
          ? await agents.authoring.getAgent(tenantId, baseline.resourceId)
          : (
              await agents.authoring.createAgent({
                ...who,
                name: candidate.title,
                spec,
                idempotencyKey: key
              })
            ).agent;
        if (agent.createdBy !== userId) throw changed();
        let draft = await agents.authoring.getDraft(tenantId, agent.id);
        if (draft.digest !== expected) {
          if (!baseline || (await fingerprint(actor, 'Agent', baseline)) !== reviewed)
            throw changed();
          draft = await agents.authoring.updateDraft({
            ...who,
            agentId: agent.id,
            expectedVersion: draft.version,
            spec
          });
        }
        const { run } = await agents.builder.construct(
          { tenantId, userId },
          {
            agentId: agent.id,
            expectedDraftVersion: draft.version,
            idempotencyKey: `keeco-creation:${creatorDigest({ id, expected })}`
          }
        );
        if (run.status !== 'succeeded' || !run.candidateId) throw Error('智能体构建未通过。');
        const built = await agents.lifecycle.getCandidate(tenantId, run.candidateId);
        if (built.sourceEvidence?.draftDigest !== expected) throw changed();
        const target = { agentId: agent.id, candidateId: run.candidateId };
        const status = await agents.lifecycle.admissionStatus(tenantId, run.candidateId);
        if (status === 'revoked') throw changed();
        const previous =
          status === 'approved' &&
          (await agents.authoring.listRevisions(tenantId, agent.id, { limit: 200 })).find(
            (revision) => revision.candidateId === run.candidateId
          );
        const revision =
          previous ||
          (await agents.admission.requestAdmission({ tenantId, userId }, target)).revision;
        if (!revision) throw Error('智能体未通过发布准入。');
        await agents.lifecycle.activateForPersonalUse({
          ...who,
          agentId: agent.id,
          revisionId: revision.id
        });
        return { resourceId: agent.id, revisionId: revision.id };
      }
      if (asset.kind === 'Workflow') {
        const spec = parseWorkflowSpec(asset.definition);
        const expected = canonicalizeWorkflowSpec(spec).digest;
        const workflow = baseline
          ? await agents.workflows.getWorkflow(tenantId, baseline.resourceId)
          : (
              await agents.workflows.createWorkflow({
                ...who,
                name: candidate.title,
                spec,
                idempotencyKey: key
              })
            ).workflow;
        if (workflow.createdBy !== userId) throw changed();
        const draft = await agents.workflows.getDraft(tenantId, workflow.id);
        if (draft.digest !== expected) {
          if (!baseline || (await fingerprint(actor, 'Workflow', baseline)) !== reviewed)
            throw changed();
          await agents.workflows.saveDraft({
            ...who,
            workflowId: workflow.id,
            expectedVersion: draft.version,
            spec
          });
        }
        const lifecycle = agents.workflowLifecycle;
        const frozen = await lifecycle.createCandidate({ ...who, workflowId: workflow.id });
        const target = { ...who, workflowId: workflow.id, candidateId: frozen.candidate.id };
        if (frozen.snapshot.behaviorDigest !== expected) throw changed();
        const status = await lifecycle.admissionStatus(tenantId, target.candidateId);
        if (status === 'revoked') throw changed();
        if (status !== 'approved') await lifecycle.recordValidation(target);
        const previous =
          status === 'approved' &&
          (await agents.store.listWorkflowRevisions(tenantId, workflow.id, { limit: 200 })).find(
            (revision) => revision.candidateId === target.candidateId
          );
        const revision = previous || (await lifecycle.admitCandidate(target)).revision;
        if (!revision) throw Error('工作流需要完成其声明的发布校验。');
        const { release } = await lifecycle.publishRelease({
          ...who,
          workflowId: workflow.id,
          revisionId: revision.id,
          channel: 'stable',
          environmentId: options.workspaceId
        });
        return { resourceId: workflow.id, revisionId: release.id };
      }
      throw Error('候选资源缺少可发布的定义。');
    }
  };
}

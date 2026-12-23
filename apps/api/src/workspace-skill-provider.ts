import {
  effectiveApprovalMode,
  inheritsSessionCapabilities,
  type RunRecord
} from '@keeco/agent-runtime';
import {
  parseAgentSkill,
  skillInvocationMetadata,
  STANDARD_SKILL_NAME_PATTERN
} from '@keeco/imports';
import type { ProjectFileToolsPort } from '@keeco/plugins/composition/libraries/workspace/files';

const prefix = '.agents/skills';
const sizeLimit = 64 * 1024;
type Authorize = (
  run: RunRecord,
  capability: string,
  args: Record<string, unknown>
) => Promise<void>;

/** Discover workspace skills under the same principal, resource and read policy as project files.
 * The catalog carries metadata and a versioned read target. */
export function workspaceSkillProvider(
  files: Pick<ProjectFileToolsPort, 'list' | 'read'>,
  authorize: Authorize
) {
  function context(run: RunRecord, signal?: AbortSignal) {
    const principal = run.input.principal;
    const session = run.input.sessionContext;
    if (
      !session ||
      !run.binding?.workspaceSkillDiscovery ||
      !principal ||
      principal.subject.kind !== 'user' ||
      principal.delegatedBy ||
      principal.source === 'automation' ||
      session.parentRunId ||
      run.parentRunId ||
      !inheritsSessionCapabilities(run.binding) ||
      run.binding.agentDebug ||
      effectiveApprovalMode(run) === 'always_ask'
    )
      return null;
    return {
      actor: { tenantId: principal.tenantId, userId: principal.subject.id },
      sessionId: session.sessionId,
      ...(signal ? { signal } : {})
    };
  }
  async function document(run: RunRecord, name: string, projectId: string, signal?: AbortSignal) {
    const ctx = context(run, signal);
    if (!ctx) return;
    const path = prefix + '/' + name + '/SKILL.md';
    const lines = { start: 1, count: 48 };
    await authorize(run, 'workspace.files.read', { path, lines });
    const page = await files.read({ ...ctx, path, offset: 0, lines });
    if (page.formatClass !== 'text' || page.file.sizeBytes > sizeLimit) return;
    const parsed = parseAgentSkill(new TextEncoder().encode(page.text), name);
    const { invocation } = skillInvocationMetadata(page.text);
    const slash = /^\s*\/([\p{L}\p{N}_.-]+)(?=\s|$)/u.exec(run.input.prompt)?.[1];
    if (!(slash === name ? invocation.user : invocation.model)) return;
    const digest = page.file.digest;
    return {
      kind: 'skill' as const,
      id: ['workspace', projectId, digest, name].join('/'),
      name,
      description: String(parsed.metadata.description),
      digest,
      file: { path, expectedVersion: page.file.version }
    };
  }
  return async (run: RunRecord) => {
    const ctx = context(run);
    if (!ctx) return [];
    await authorize(run, 'workspace.files.list', { prefix });
    const directory = await files.list({ ...ctx, prefix });
    const names = directory.entries
      .filter(
        (e) =>
          e.kind === 'directory' && e.name.length <= 64 && STANDARD_SKILL_NAME_PATTERN.test(e.name)
      )
      .map((e) => e.name)
      .sort()
      .slice(0, 64);
    const rows = [];
    for (const name of names) {
      const row = await document(run, name, directory.projectId).catch(() => undefined);
      if (row) rows.push(row);
    }
    if (rows.length) {
      await authorize(run, 'workspace.files.list', { prefix });
      if ((await files.list({ ...ctx, prefix })).projectId !== directory.projectId) return [];
    }
    return rows;
  };
}

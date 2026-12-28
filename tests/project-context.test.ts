import { describe, expect, it, vi } from 'vitest';
import { localProjectContextSource } from '../apps/api/src/local-project-context.js';
import type { Pool } from 'pg';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import { ReferenceMaterialChangedError } from '@keeco/agent-runtime';
import {
  createAssistantMessage,
  createToolResultMessage,
  ToolCallId
} from '@keeco/harness/runtime/types';
import { visibleProjectOperations } from '../packages/execution-plane/src/harness/project-operations.js';
import type { ProjectContextSnapshot } from '@keeco/contracts';
import {
  pgProjectContextSource,
  projectContextContributor,
  type ProjectContextSource
} from '@keeco/execution-plane';

const principal: ExecutionPrincipal = {
  tenantId: 'tenant',
  workspaceId: 'workspace',
  subject: { kind: 'user', id: 'owner' },
  source: 'http-session',
  delegatedBy: null
};
const scope = { tenantId: 'tenant', workspaceId: 'workspace' };

const snapshot = (over: Partial<ProjectContextSnapshot> = {}): ProjectContextSnapshot => ({
  format: 'keeco.project-context.v1',
  projectId: 'project-1',
  name: '个人产品',
  description: 'bounded description',
  lifecycle: 'active',
  materials: [
    {
      id: 'material-1',
      kind: 'document',
      title: '需求说明.md',
      format: 'markdown',
      pinnedVersion: 3,
      source: 'current'
    }
  ],
  ...over
});

describe('project context contributor', () => {
  const pair = (id: string, name: string, value: unknown, isError = false) => [
    createAssistantMessage({
      source: { provider: 'fixture', model: 'model' },
      content: [{ type: 'tool-call', name, id: ToolCallId(id), arguments: '{}' }]
    }),
    createToolResultMessage({
      callId: ToolCallId(id),
      isError,
      content: [{ type: 'text', text: JSON.stringify(value) }]
    })
  ];

  it('omits only the exact same-run operations proved by visible successful tool results', async () => {
    const file = { file: { path: 'app.ts', version: 2 } };
    const command = { id: 'execution', status: 'completed', result: { exitCode: 0 } };
    const messages = [
      ...pair('write', 'workspace.files.write', { file: { path: 'test.ts', version: 1 } }),
      ...pair('older', 'workspace.files.write', { file: { path: 'app.ts', version: 1 } }),
      ...pair('edit', 'workspace.files.edit', { ...file, replacements: 1 }),
      ...pair('missing', 'workspace.files.edit', file),
      ...pair('zero', 'workspace.files.edit', { ...file, replacements: 0 }),
      ...pair('partial', 'workspace.files.edit', { ...file, replacements: 1, truncated: true }),
      ...pair('cmd', 'project.process.run', command),
      ...pair('review', 'project.process.review', command),
      ...pair('partial-command', 'project.process.run', { ...command, truncated: true }),
      ...pair('invalid-command', 'project.process.run', { ...command, result: { exitCode: '0' } }),
      ...pair('bad', 'workspace.files.write', file, true),
      ...pair('read', 'workspace.files.read', file),
      ...pair('short', 'workspace.files.write', { truncated: true })
    ];
    const visible = visibleProjectOperations('run', messages)!;
    expect(visible.edits).toHaveLength(2);
    expect(visible.commands).toHaveLength(1);
    expect(JSON.stringify(visible)).not.toContain('app.ts');
    const edit = {
      runId: 'run',
      callId: 'tool:edit',
      path: 'app.ts',
      version: 2,
      status: 'committed'
    };
    const previous = { ...edit, runId: 'previous' };
    const state = { runId: 'run', executionId: 'execution', status: 'completed', exitCode: 0 };
    const folder = {
      format: 'keeco.session-folder.v1' as const,
      fileRootId: 'root',
      folderRevision: 1,
      instructions: 'workspace',
      historicalOperations: { edits: [edit, previous], commands: [state] }
    };
    const source = vi.fn<ProjectContextSource>(async () => structuredClone(folder));
    const contributor = projectContextContributor(source);
    const input = { runId: 'run', principal, scope, sessionId: 'session' };
    const request = { ...input, visibleProjectOperations: visible };
    const content = await contributor.contribute(request);
    expect(source).toHaveBeenCalledWith(
      { tenantId: 'tenant', userId: 'owner' },
      'session',
      undefined,
      { edits: 2, commands: 1 }
    );
    expect(JSON.parse(content!).historicalOperations).toEqual({ edits: [previous], commands: [] });
    expect(JSON.parse((await contributor.contribute(input))!)).toEqual(folder);
    edit.version++;
    expect(JSON.parse((await contributor.contribute(request))!).historicalOperations.edits).toEqual(
      [edit, previous]
    );
    edit.version--;
    edit.status = 'inspect-before-retrying';
    state.exitCode = 1;
    expect(JSON.parse((await contributor.contribute(request))!)).toEqual(folder);
    await expect(contributor.validate!(request, content!)).rejects.toBeInstanceOf(
      ReferenceMaterialChangedError
    );
    folder.fileRootId = 'replacement';
    await expect(contributor.validate!(request, content!)).rejects.toThrow(
      'project_context_changed_during_assembly'
    );
    source.mockRejectedValueOnce(new Error('revoked'));
    await expect(contributor.validate!(request, content!)).rejects.toThrow('revoked');
  });

  it('resumes only active local projects and filters receipts already visible in the run', async () => {
    const project = {
      id: 'project',
      name: 'demo',
      localFolder: true,
      lifecycle: 'active',
      folderRevision: 3
    };
    const command = { executionId: 'cmd', status: 'completed', runId: 'run', exitCode: 1 };
    const edit = {
      runId: 'run',
      callId: 'tool:save',
      path: 'app.ts',
      version: 4,
      status: 'committed'
    };
    const sessionCheckpoint = vi.fn().mockResolvedValue({ edits: [edit], commands: [command] });
    const source = localProjectContextSource({
      files: { target: vi.fn().mockResolvedValue({ projectId: project.id }) },
      projects: { get: vi.fn().mockResolvedValue(project) },
      materials: { list: vi.fn().mockResolvedValue([]) },
      sessionCheckpoint
    });
    const contributor = projectContextContributor(source);
    const request = {
      runId: 'run',
      principal,
      scope,
      sessionId: 'session',
      visibleProjectOperations: visibleProjectOperations(
        'run',
        pair('save', 'workspace.files.write', { file: { path: edit.path, version: edit.version } })
      )!
    };
    const read = async () => JSON.parse((await contributor.contribute(request))!);
    expect((await read()).historicalOperations).toEqual({ edits: [], commands: [command] });
    expect(sessionCheckpoint).toHaveBeenCalledWith(
      { tenantId: 'tenant', userId: 'owner' },
      'project',
      'session',
      { edits: 1, commands: 0, folderRevision: 3 }
    );
    expect(
      await contributor.contribute({
        ...request,
        principal: {
          ...principal,
          source: 'peer-device',
          peerAccess: {
            pairingId: 'pair',
            grantId: 'grant',
            revision: 1,
            deviceId: 'phone',
            sessionId: request.sessionId
          }
        }
      })
    ).toBeNull();
    sessionCheckpoint.mockRejectedValueOnce(new Error('revoked'));
    expect((await read()).historicalOperations).toBeUndefined();
    project.localFolder = false;
    expect((await read()).historicalOperations).toBeUndefined();
    project.localFolder = true;
    project.lifecycle = 'archived';
    expect((await read()).historicalOperations).toBeUndefined();
    expect(sessionCheckpoint).toHaveBeenCalledTimes(2);
  });
  it('carries owner context, reports unavailable projects and skips non-user principals', async () => {
    const source: ProjectContextSource = vi.fn(async (_actor, sessionId) =>
      sessionId === 'linked' ? snapshot() : null
    );
    const contributor = projectContextContributor(source);
    const content = await contributor.contribute({
      runId: 'run',
      principal,
      scope,
      sessionId: 'linked'
    });
    expect(content).toBe(JSON.stringify(snapshot()));
    expect(source).toHaveBeenCalledWith(
      { tenantId: 'tenant', userId: 'owner' },
      'linked',
      undefined
    );
    const plainRequest = { runId: 'run', principal, scope, sessionId: 'plain' };
    const plain = await contributor.contribute(plainRequest);
    expect(JSON.parse(plain!)).toMatchObject({ projectId: null });
    expect(plain).toContain('会话已授权的工作区');
    expect(plain).not.toContain('project.files');
    await expect(contributor.validate!(plainRequest, plain!)).resolves.toBeUndefined();
    await expect(
      contributor.validate!({ ...plainRequest, sessionId: 'linked' }, plain!)
    ).rejects.toThrow('project_context_changed_during_assembly');
    expect(await contributor.contribute({ runId: 'run', principal: null, scope })).toBeNull();
    expect(
      await contributor.contribute({
        runId: 'run',
        principal: { ...principal, subject: { kind: 'service', id: 'agent' } },
        scope
      })
    ).toBeNull();
  });

  it('refuses scope substitution instead of reading cross-tenant projects', async () => {
    const source: ProjectContextSource = vi.fn(async () => snapshot());
    const contributor = projectContextContributor(source);
    await expect(
      contributor.contribute({
        runId: 'run',
        principal,
        scope: { tenantId: 'foreign', workspaceId: 'workspace' },
        sessionId: 'linked'
      })
    ).rejects.toThrow('项目上下文作用域与提交主体不匹配。');
    expect(source).not.toHaveBeenCalled();
  });

  it('allows coding in an ungrouped session and revalidates an explicitly selected local folder', async () => {
    let folder: { id: string; path: string } | null = null;
    const source = localProjectContextSource({
      canSearchPaths: async () => true,
      sessionFolder: async () => folder,
      files: { target: vi.fn().mockRejectedValue(new Error('project_session_required')) },
      projects: { get: vi.fn() },
      materials: { list: vi.fn() }
    });
    const contributor = projectContextContributor(source);
    const request = { runId: 'run', principal, scope, sessionId: 'plain' };
    const before = (await contributor.contribute(request))!;
    expect(JSON.parse(before)).toMatchObject({
      projectId: null,
      instructions: expect.stringContaining('交付独立源码文件可以直接在会话中完成')
    });
    expect(before).toContain('local.paths.search');
    expect(before).not.toContain('仅对编程请求');
    await contributor.validate!(request, before);
    folder = { id: 'root', path: '/selected' };
    await expect(contributor.validate!(request, before)).rejects.toThrow(
      'project_context_changed_during_assembly'
    );
    const filesOnly = (await contributor.contribute(request))!;
    expect(filesOnly).not.toContain('project.process.run');
    expect(JSON.parse(filesOnly)).toMatchObject({
      format: 'keeco.session-folder.v1',
      fileRootId: 'root',
      instructions: expect.stringContaining('仅对编程请求')
    });
  });

  it('treats identity drift as a hard error and content drift as one reassembly', async () => {
    let current = snapshot();
    const source: ProjectContextSource = vi.fn(async () => current);
    const contributor = projectContextContributor(source);
    const request = { runId: 'run', principal, scope, sessionId: 'linked' };
    const content = (await contributor.contribute(request))!;
    // Unchanged content revalidates without any error.
    await expect(contributor.validate!(request, content)).resolves.toBeUndefined();

    // Description edits and source-status drift keep the identity: the
    // documented single-reassembly path, not a hard failure.
    current = snapshot({
      description: 'edited later',
      materials: [{ ...snapshot().materials[0]!, source: 'revised' }]
    });
    await expect(contributor.validate!(request, content)).rejects.toThrow(
      ReferenceMaterialChangedError
    );

    // A changed pinned version is identity drift: hard error, no reassembly.
    current = snapshot({
      materials: [{ ...snapshot().materials[0]!, pinnedVersion: 4 }]
    });
    await expect(contributor.validate!(request, content)).rejects.toThrow(
      'project_context_changed_during_assembly'
    );

    // A newly emptied or populated collection is identity drift.
    current = snapshot({ materials: [] });
    await expect(contributor.validate!(request, content)).rejects.toThrow(
      'project_context_changed_during_assembly'
    );

    // Project switch and lifecycle change are identity drift.
    current = snapshot({ projectId: 'project-2' });
    await expect(contributor.validate!(request, content)).rejects.toThrow(
      'project_context_changed_during_assembly'
    );
    current = snapshot({ lifecycle: 'archived' });
    await expect(contributor.validate!(request, content)).rejects.toThrow(
      'project_context_changed_during_assembly'
    );

    // Project rename is content drift: one reassembly, same identity.
    current = snapshot({ name: 'renamed project' });
    await expect(contributor.validate!(request, content)).rejects.toThrow(
      ReferenceMaterialChangedError
    );

    // Empty-to-empty validates; empty-to-present does not.
    current = snapshot({ materials: [] });
    const emptyContent = (await contributor.contribute(request))!;
    await expect(contributor.validate!(request, emptyContent)).resolves.toBeUndefined();
    current = snapshot();
    await expect(contributor.validate!(request, emptyContent)).rejects.toThrow(
      'project_context_changed_during_assembly'
    );
  });

  it('wraps the shared PG reader without transforming its result', async () => {
    const source = pgProjectContextSource({
      query: vi.fn(async () => ({ rows: [] }))
    } as unknown as Pool);
    await expect(source({ tenantId: 't', userId: 'u' }, 'session')).resolves.toBeNull();
  });
});

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configSchema } from '@keeco/config';
import { expect, it } from 'vitest';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { creationPackage } from '../apps/api/src/keeco-creation-materials.js';
import { nativeCreationFiles } from '../apps/api/src/keeco-creation-candidate.js';
import { emptyGraphWorkflow } from '@keeco/plugins/agents';
import { creatorAgentSpec } from '@keeco/agent-creator';
import type {
  KeeCoCreationCandidate,
  KeeCoCreationFile,
  KeeCoCreationKind,
  KeeCoCreationMemberTarget
} from '@keeco/contracts';
import {
  ModelPublicationRevisionService,
  PersonalLocalModelAccessPolicy
} from '@keeco/model-gateway';
import { openSqliteModelPublicationRevisionStore } from './helpers/local-stores.js';

it('generates and publishes reviewed session candidates in one KeeCo-Creation plugin', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-creation-'));
  const key = randomBytes(32);
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  let responses: KeeCoCreationFile[][] = [];
  const messages: string[] = [];
  const wire = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    messages.push(Buffer.concat(chunks).toString());
    const files = responses.shift();
    if (!files) {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        choices: [
          {
            message: { role: 'assistant', content: JSON.stringify({ files }) },
            finish_reason: 'stop'
          }
        ],
        usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 }
      })
    );
  });
  try {
    await new Promise<void>((resolve) => wire.listen(0, '127.0.0.1', resolve));
    const config = configSchema.parse({
      personal: {
        dataRoot: join(root, 'data'),
        externalAgents: {
          codex: null,
          claudeCode: null,
          opencode: null,
          zcode: null,
          workbuddy: null
        }
      },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'local_authoring'
      },
      logging: { level: 'silent' }
    });
    const start = () =>
      startPersonalLocal(config, {
        admissionRuns: true,
        userTerminalHome: root,
        hostKey: {
          id: 'test',
          state: async () => 'available',
          current: async () => ({ keyId: 'test', key }),
          historical: async () => null,
          close: async () => {}
        }
      });
    host = await start();
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: 'local_authoring=' + boot.token
    };
    const api = async (url: string, payload?: object, status = 200) => {
      const res = await host!.app.inject({
        method: payload ? 'POST' : 'GET',
        url,
        headers,
        ...(payload ? { payload } : {})
      });
      expect(res.statusCode, res.body).toBe(status);
      return res.json();
    };

    const legacy = ['agent-creator', 'skill-creator', 'agent-optimizer', 'skill-optimizer'];
    const catalogPath = '/api/v1/standard-plugins/packages';
    const installationsPath = '/api/v1/standard-plugins/installations';
    const prefix = '/api/v1/keeco-creation';
    const catalog = await api(catalogPath);
    const platform = catalog.builtins as {
      key: string;
      components: { kind: string; id: string }[];
    }[];
    expect(platform).toContainEqual(
      expect.objectContaining({
        key: 'keeco-creation',
        packageKey: creationPackage.packageKey,
        name: { 'zh-CN': 'KeeCo 创作', en: 'KeeCo-Creation' }
      })
    );
    expect(
      platform
        .find(({ key }) => key === 'keeco-creation')
        ?.components.map(({ id }) => id)
        .sort()
    ).toEqual([
      'skill:create-agent',
      'skill:create-plugin',
      'skill:create-skill',
      'skill:create-workflow',
      'skill:keeco-creation',
      'skill:keeco-package-assembly',
      'skill:optimize-agent',
      'skill:optimize-plugin',
      'skill:optimize-skill',
      'skill:optimize-workflow'
    ]);
    expect(platform.some(({ key }) => legacy.includes(key))).toBe(false);
    const items = (await api('/api/v1/session-plugins')).items as { packageKey: string }[];
    expect(items.map(({ packageKey }) => packageKey)).toEqual(expect.arrayContaining(legacy));
    expect(
      ((await api('/api/v1/session-commands')).commands as { command: string }[])
        .map((command) => command.command)
        .sort()
    ).toEqual(['/agent-creator', '/agent-optimize', '/skill-creator', '/skill-optimize']);
    expect((await api('/api/v1/ui-plugins')).bindings).toContainEqual(
      expect.objectContaining({ pluginKey: 'keeco.creation', active: true })
    );
    const hasCreationTool = () =>
      host!.runtime.harness.capabilityCatalog.list().some(({ id }) => id === 'creation.catalog');
    const current = async () =>
      (await api(installationsPath)).find(
        (row: { revision: { packageKey: string } }) =>
          row.revision.packageKey === creationPackage.packageKey
      ).installation;
    const changeCreation = async (
      action: 'enable' | 'disable' | 'upgrade' | 'revoke',
      targetPackageId?: string
    ) => {
      const row = await current();
      return api(installationsPath + '/' + row.id + '/' + action, {
        expectedControlVersion: row.controlVersion,
        targetPackageId
      });
    };
    expect(hasCreationTool()).toBe(true);
    const original = await current();
    expect(original.observedState).toBe('active');
    expect(await changeCreation('disable')).toMatchObject({ observedState: 'installed_disabled' });
    expect(hasCreationTool()).toBe(false);
    expect((await api('/api/v1/ui-plugins')).bindings).toContainEqual(
      expect.objectContaining({ pluginKey: 'keeco.creation', active: false })
    );
    await api(`${prefix}/sessions`, undefined, 503);
    const imported = await api('/api/v1/standard-plugins/imports', {
      format: 'keeco-manifest',
      idempotencyKey: 'guidance-update',
      expectedHeadDigest: creationPackage.digest,
      files: creationPackage.files
        .filter((file) => file.path !== 'plugin.json')
        .map(({ path, content }) => ({
          path,
          contentBase64: (path === 'skills/create-skill/SKILL.md'
            ? Buffer.concat([content, Buffer.from('\n独立安装的新版技能正文。\n')])
            : Buffer.from(content)
          ).toString('base64')
        }))
    });
    expect(await changeCreation('upgrade', imported.revision.packageId)).toMatchObject({
      id: original.id,
      packageId: imported.revision.packageId
    });
    expect(await changeCreation('enable')).toMatchObject({ observedState: 'active' });
    expect(hasCreationTool()).toBe(true);

    const provider = await api(
      '/api/v1/model-providers?scope=own',
      {
        providerKey: 'creation-fixture',
        name: 'Fixture',
        baseUrl: `http://127.0.0.1:${(wire.address() as { port: number }).port}/v1`,
        apiKey: 'fixture-only'
      },
      201
    );
    const model = await api(
      '/api/v1/models?scope=own',
      {
        providerId: provider.data.id,
        modelId: 'fixture',
        name: 'Fixture',
        upstreamModelId: 'fixture',
        protocol: 'openai.chat',
        contextLength: 32768,
        maxOutputTokens: 4096
      },
      201
    );
    await api('/api/self/v1/models/default', { defaultModelId: model.data.id });

    const session = async (key: string) => {
      const { sessionId } = await api(
        '/api/v1/sessions',
        { commandKey: key, title: 'KeeCo 创作' },
        201
      );
      return `${prefix}/sessions/${sessionId}`;
    };
    const home = await session('creation-main');
    const other = await session('creation-other');
    const generate = (
      path: string,
      kind: KeeCoCreationKind,
      files: KeeCoCreationFile[],
      baseId: string | null = null,
      previousId?: string
    ) => {
      expect(responses).toEqual([]);
      responses.push(files);
      return api(`${path}/candidates`, {
        kind,
        baseId,
        brief: 'Prepare the review resource.',
        ...(previousId && { previousId })
      });
    };
    const publish = (path: string, id: string, digest: string, status = 200) =>
      api(`${path}/candidates/${id}/publish`, { digest }, status);
    const skillDefinition = {
      kind: 'Skill' as const,
      id: 'example',
      key: 'reviewed',
      name: 'Reviewed',
      version: '1.0.0',
      definition: 'Return the key point.'
    };
    const skillFiles = nativeCreationFiles(skillDefinition);
    responses = [[{ path: 'keeco.yaml', text: 'kind: Invalid' }], skillFiles];
    let skill = await api(`${home}/candidates`, {
      kind: 'Skill',
      baseId: null,
      brief: 'Make an evidence skill.'
    });
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain('diagnostic');
    expect(messages[1]).toContain('独立安装的新版技能正文。');
    expect(messages[1]).toContain('Skill/create-skill');
    expect(messages[1]).toContain('收到诊断时只修正指出的问题');
    expect((await api(`${prefix}/releases`)).releases).toEqual([]);
    expect((await api(`${home}/candidate`)).candidate).toMatchObject({
      files: skill.files,
      brief: 'Make an evidence skill.'
    });
    expect((await api(`${other}/candidate`)).candidate).toBeNull();
    await publish(other, skill.id, skill.digest, 404);
    await publish(home, skill.id, 'sha256:' + '0'.repeat(64), 409);

    const obsolete = skill;
    const revisedFiles = nativeCreationFiles({
      ...skillDefinition,
      definition: 'Return the key point in one sentence.'
    });
    skill = await generate(home, 'Skill', revisedFiles, null, obsolete.id);
    await publish(home, obsolete.id, obsolete.digest, 409);
    const released = await publish(home, skill.id, skill.digest);
    expect(await publish(home, skill.id, skill.digest)).toEqual(released);

    const improvedFiles = nativeCreationFiles({
      ...skillDefinition,
      version: released.version,
      definition: 'Return the key point and a citation.'
    });
    const improvement = await generate(home, 'Skill', improvedFiles, skill.id);
    const competing = await generate(other, 'Skill', improvedFiles, skill.id);
    expect(improvement.changes).toContainEqual(
      expect.objectContaining({
        path: 'keeco.yaml',
        before: expect.stringContaining('version: 1.0.1'),
        after: expect.stringContaining('version: 1.0.2')
      })
    );
    const improved = await publish(home, improvement.id, improvement.digest);
    expect(improved.resourceId).toBe(released.resourceId);
    expect(improved.revisionId).not.toBe(released.revisionId);
    await publish(other, competing.id, competing.digest, 409);

    const workflowFiles = nativeCreationFiles({
      kind: 'Workflow',
      id: 'example',
      key: 'workflow',
      name: 'Review workflow',
      version: '1.0.0',
      definition: emptyGraphWorkflow('Review workflow')
    });
    const workflow = await generate(home, 'Workflow', workflowFiles);
    expect(await publish(home, workflow.id, workflow.digest)).toMatchObject({ kind: 'Workflow' });
    const pluginManifest =
      [
        'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata:\n  name: review-tools\n  version: 1.0.0\n  title: Review tools\nspec:\n  contains:\n    plugins: [evidence-kit]\n    workflows: [workflow]',
        'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata:\n  name: evidence-kit\nspec:\n  contains:\n    skills: [reviewed]',
        skillFiles[0]!.text.trim().replace('  version: 1.0.0\n', ''),
        workflowFiles[0]!.text.trim().replace('  version: 1.0.0\n', '')
      ].join('\n---\n') + '\n';
    const plugin = await generate(home, 'Plugin', [
      { path: 'keeco.yaml', text: pluginManifest },
      skillFiles[1]!,
      workflowFiles[1]!
    ]);
    expect(plugin.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'Plugin/evidence-kit', owner: 'Plugin/review-tools' }),
        expect.objectContaining({ key: 'Skill/reviewed', owner: 'Plugin/evidence-kit' }),
        expect.objectContaining({ key: 'Workflow/workflow', owner: 'Plugin/review-tools' })
      ])
    );
    expect(await publish(home, plugin.id, plugin.digest)).toMatchObject({
      kind: 'Plugin',
      resourceId: 'review-tools'
    });

    const context = host.runtime.context;
    const models = context.personalLocalModelCatalog.catalog;
    const revisions = await openSqliteModelPublicationRevisionStore(context.sqliteDatabase);
    const actor = { tenantId: boot.owner.tenantId, userId: boot.owner.userId };
    const pin = await new ModelPublicationRevisionService(
      models,
      new PersonalLocalModelAccessPolicy(models, async (subject) => [subject]),
      revisions
    ).capture(actor, model.data.id);
    const spec = creatorAgentSpec({
      key: 'review-agent',
      newSkills: [],
      content: {
        name: 'Review agent',
        description: '',
        instruction: 'Review the evidence.',
        existingSkillIds: [],
        pluginSelections: [],
        sandbox: false
      },
      resources: {
        model: { id: pin.modelId, catalogId: pin.catalogId, revisionDigest: pin.revisionDigest },
        plugins: [],
        skills: []
      }
    });
    const agent = await generate(
      home,
      'Agent',
      nativeCreationFiles({
        kind: 'Agent',
        id: 'example',
        key: 'review-agent',
        name: 'Review agent',
        version: '1.0.0',
        definition: spec
      })
    );
    expect(await publish(home, agent.id, agent.digest)).toMatchObject({ kind: 'Agent' });

    const memberSession = await session('creation-members');
    const selected = (await api(`${prefix}/baselines/${plugin.id}`)) as KeeCoCreationCandidate;
    expect(selected.members).toEqual(plugin.members);
    const memberRequest = (target: KeeCoCreationMemberTarget, previousId?: string) => ({
      kind: 'Plugin',
      baseId: selected.id,
      brief: 'Create or improve the selected member.',
      memberTarget: target,
      ...(previousId ? { previousId } : {})
    });
    const generateMember = async (
      target: KeeCoCreationMemberTarget,
      files: KeeCoCreationFile[],
      previousId?: string,
      invalid?: KeeCoCreationFile[]
    ) => {
      expect(responses).toEqual([]);
      responses.push(...(invalid ? [invalid] : []), files);
      return (await api(
        `${memberSession}/candidates`,
        memberRequest(target, previousId)
      )) as KeeCoCreationCandidate;
    };
    const compose = (files: KeeCoCreationFile[], text: string, added: KeeCoCreationFile[] = []) =>
      files.map((file) => (file.path === 'keeco.yaml' ? { ...file, text } : file)).concat(added);
    const editFile = (
      files: KeeCoCreationFile[],
      path: string,
      transform: (text: string) => string
    ) => files.map((file) => (file.path === path ? { ...file, text: transform(file.text) } : file));
    const memberPath = (files: KeeCoCreationFile[]) => files[1]!.path;
    const draftFiles = compose(
      selected.files,
      pluginManifest.replace('version: 1.0.0', 'version: 1.0.1')
    );
    const firstEdit = editFile(draftFiles, memberPath(skillFiles), (text) =>
      text.replace('Return the key point.', 'Return one sourced point.')
    );
    const outsideEdit = editFile(firstEdit, memberPath(workflowFiles), (text) =>
      text.replace('Review workflow', 'Unrelated rewrite')
    );
    await api(
      `${memberSession}/candidates`,
      memberRequest({ mode: 'optimize', memberKey: 'Skill/nonexistent' }),
      409
    );
    let memberDraft = await generateMember(
      { mode: 'optimize', memberKey: 'Skill/reviewed' },
      firstEdit,
      undefined,
      outsideEdit
    );
    expect(messages.at(-1)).toContain('diagnostic');
    expect(memberDraft.memberChange).toMatchObject({
      mode: 'optimize',
      memberKey: 'Skill/reviewed',
      changes: expect.arrayContaining([expect.objectContaining({ path: memberPath(skillFiles) })])
    });
    expect(memberDraft.files).toContainEqual(workflowFiles[1]);

    const packagedAgent = nativeCreationFiles({
      kind: 'Agent',
      id: 'sample',
      key: 'local-agent',
      name: 'New local agent',
      version: '1.0.0',
      definition: spec
    });
    const packagedWorkflow = nativeCreationFiles({
      kind: 'Workflow',
      id: 'sample',
      key: 'local-workflow',
      name: 'New local workflow',
      version: '1.0.0',
      definition: emptyGraphWorkflow('New local workflow')
    });
    const packagedSkill = nativeCreationFiles({
      kind: 'Skill',
      id: 'sample',
      key: 'local-skill',
      name: 'New local skill',
      version: '1.0.0',
      definition: 'Write a summary.'
    });
    const variants = [
      {
        kind: 'Plugin',
        group: 'plugins',
        key: 'local-plugin',
        title: 'New local plugin',
        docs: [
          {
            path: 'keeco.yaml',
            text: 'apiVersion: keeco.dev/v1alpha1\nkind: Plugin\nmetadata:\n  name: local-plugin\n  title: New local plugin\nspec: {}\n'
          }
        ]
      },
      {
        kind: 'Skill',
        group: 'skills',
        key: 'local-skill',
        title: 'New local skill',
        docs: packagedSkill
      },
      {
        kind: 'Agent',
        group: 'agents',
        key: 'local-agent',
        title: 'New local agent',
        docs: packagedAgent
      },
      {
        kind: 'Workflow',
        group: 'workflows',
        key: 'local-workflow',
        title: 'New local workflow',
        docs: packagedWorkflow
      }
    ] as const;
    for (const { kind, group, key, title, docs } of variants) {
      const currentManifest = memberDraft.files.find(({ path }) => path === 'keeco.yaml')!.text;
      const parent = '\n  name: evidence-kit\nspec:\n  contains:\n';
      const withMember =
        group === 'skills'
          ? currentManifest.replace('    skills: [reviewed]', `    skills: [reviewed, ${key}]`)
          : currentManifest.replace(parent, `${parent}    ${group}: [${key}]\n`);
      // The bundle carries one version on its root; definition paths for siblings remain distinct.
      const childManifest = docs[0]!.text
        .replace('  version: 1.0.0\n', '')
        .replace('path: workflow.json', 'path: workflows/local-workflow/workflow.json');
      const files = compose(
        memberDraft.files,
        `${withMember}---\n${childManifest}`,
        docs
          .slice(1)
          .map((file) =>
            file.path === 'workflow.json'
              ? { ...file, path: 'workflows/local-workflow/workflow.json' }
              : file
          )
      );
      const prior = memberDraft;
      memberDraft = await generateMember(
        { mode: 'create', parentKey: 'Plugin/evidence-kit', kind },
        files,
        prior.id
      );
      expect(messages.at(-1)).toContain(`Skill/create-${kind.toLowerCase()}`);
      expect(memberDraft.memberChange).toMatchObject({
        mode: 'create',
        memberKey: `${kind}/${key}`
      });
      expect(memberDraft.members).toContainEqual(
        expect.objectContaining({ owner: 'Plugin/evidence-kit', key: `${kind}/${key}` })
      );
      await publish(memberSession, prior.id, prior.digest, 409);
      const changed = editFile(memberDraft.files, 'keeco.yaml', (text) =>
        text.replace(
          `title: ${kind === 'Plugin' ? title : JSON.stringify(title)}`,
          `title: ${JSON.stringify('Improved ' + title)}`
        )
      );
      memberDraft = await generateMember(
        { mode: 'optimize', memberKey: `${kind}/${key}` },
        changed,
        memberDraft.id
      );
      expect(messages.at(-1)).toContain(`Skill/optimize-${kind.toLowerCase()}`);
      expect(memberDraft.memberChange).toMatchObject({
        mode: 'optimize',
        memberKey: `${kind}/${key}`
      });
    }
    const recovered = await api(`${memberSession}/candidate`);
    expect(recovered.candidate).toMatchObject({
      version: '1.0.9',
      memberChange: memberDraft.memberChange
    });
    expect(
      (await api(`${prefix}/releases`)).releases.filter(
        (release: { kind: string }) => release.kind === 'Plugin'
      )
    ).toMatchObject([{ id: plugin.id }]);
    expect(await publish(memberSession, memberDraft.id, memberDraft.digest)).toMatchObject({
      kind: 'Plugin',
      resourceId: 'review-tools',
      version: recovered.candidate.version
    });
    expect(responses).toEqual([]);
    expect(await changeCreation('disable')).toMatchObject({ observedState: 'installed_disabled' });
    await host.close();
    host = await start();
    expect(hasCreationTool()).toBe(false);
    await api(`${prefix}/sessions`, undefined, 503);
    expect(await changeCreation('enable')).toMatchObject({ observedState: 'active' });
    expect((await current()).packageId).toBe(imported.revision.packageId);
    expect(hasCreationTool()).toBe(true);
    expect((await api(`${memberSession}/candidate`)).candidate.id).toBe(recovered.candidate.id);
    expect(await changeCreation('revoke')).toMatchObject({ observedState: 'tombstoned' });
    expect(hasCreationTool()).toBe(false);
    await host.close();
    host = await start();
    expect(hasCreationTool()).toBe(false);
    await api(`${prefix}/sessions`, undefined, 503);
  } finally {
    try {
      await host?.close();
      await new Promise<void>((resolve) => wire.close(() => resolve()));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 90000);

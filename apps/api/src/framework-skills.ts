import type { ArtifactService } from '@keeco/artifacts';
import { isLocalSkillPackage } from '@keeco/contracts';
import { artifactsSkillAccess } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { parseAgentSkill } from '@keeco/imports';
import type { StandardActor, StandardPluginService } from '@keeco/plugin-platform';
import type {
  FrameworkSkill,
  SkillFramework
} from '@keeco/plugins/composition/libraries/external-protocol';
import type { SkillService } from '@keeco/skills';
import { directoryLinkType, linkSetupGuidance } from '@keeco/plugin-platform/platform-links';
import {
  fingerprint,
  IntegrationFailure,
  inventoryDigest,
  materialize,
  missing,
  realDirectory,
  skillSnapshot
} from '@keeco/plugins/composition/libraries/skills/snapshots';
import type { SqliteDatabase } from '@keeco/storage';
import { createHash } from 'node:crypto';
import { lstat, readlink, realpath, symlink, unlink } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import type { LocalActor } from './app-core.js';
import { authoredSkillSource, builtinSkillSource } from './framework-authored-skill.js';
import { skillPluginSupply } from './skill-plugin-supply.js';

function pluginActor(owner: LocalActor): StandardActor {
  return { tenantId: owner.tenantId, subjectId: owner.userId, subjectKind: 'user' };
}

export class FrameworkSkills {
  private readonly projects = new Map<
    string,
    { owner: string; path: string; dev: number; ino: number }
  >();
  constructor(
    private readonly db: SqliteDatabase,
    private readonly data: string,
    readonly frameworks: readonly SkillFramework[],
    private readonly plugins: () => StandardPluginService,
    private readonly artifacts: ArtifactService,
    private readonly choose?: (() => Promise<string | null>) | undefined,
    private readonly skills?: () => SkillService | undefined,
    private readonly ensureBuiltin?: (
      packageKey: string,
      actor: StandardActor,
      packageId: string
    ) => Promise<void>
  ) {}
  async initialize() {
    const previous = Number(
      (
        await this.db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'framework-skills'
        ])
      ).rows[0]?.version ?? 0
    );
    if (previous <= 1)
      await this.db.migrate('framework-skills', 1, [
        {
          sql: 'CREATE TABLE framework_skill_imports(owner TEXT NOT NULL, framework TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL, plugin TEXT, digest TEXT NOT NULL, app TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY(owner,app,version))'
        },
        {
          sql: 'CREATE TABLE framework_skill_links(owner TEXT NOT NULL, framework TEXT NOT NULL, destination TEXT NOT NULL, target TEXT NOT NULL, app TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY(owner,framework,destination))'
        }
      ]);
    if (previous <= 2)
      await this.db.migrate('framework-skills', 2, [
        { sql: 'ALTER TABLE framework_skill_imports ADD COLUMN path TEXT' }
      ]);
    await this.db.migrate('framework-skills', 3, [
      {
        sql: 'CREATE TABLE framework_plugin_imports(owner TEXT NOT NULL, framework TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL, plugin TEXT, digest TEXT NOT NULL, package_id TEXT NOT NULL, installation_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(owner,package_id,installation_id))'
      },
      {
        sql: 'CREATE TABLE framework_plugin_links(owner TEXT NOT NULL, framework TEXT NOT NULL, destination TEXT NOT NULL, target TEXT NOT NULL, package_key TEXT NOT NULL, package_id TEXT NOT NULL, PRIMARY KEY(owner,framework,destination))'
      }
    ]);
  }
  get targets() {
    return this.frameworks.map(({ key, label }) => ({ key, label, projects: !!this.choose }));
  }
  async pick(owner: LocalActor) {
    const selected = await this.choose?.();
    if (!selected) return null;
    const path = await realpath(selected),
      stat = await lstat(path);
    if (
      !stat.isDirectory() ||
      path === dirname(path) ||
      path === this.data ||
      path.startsWith(this.data + sep)
    )
      throw new IntegrationFailure('请选择项目目录。');
    const id = newEntityId();
    if (this.projects.size >= 128) this.projects.delete(this.projects.keys().next().value!);
    this.projects.set(id, { owner: owner.ownerId, path, dev: stat.dev, ino: stat.ino });
    return { id, path };
  }
  private async context(owner: LocalActor, framework: string, projectId?: string) {
    const adapter = this.frameworks.find((f) => f.key === framework);
    if (!adapter) throw new IntegrationFailure('此设备不支持该框架。', 403);
    if (!projectId) return { adapter, project: undefined };
    const grant = this.projects.get(projectId);
    if (!grant || grant.owner !== owner.ownerId)
      throw new IntegrationFailure('请重新选择项目目录。');
    const stat = await lstat(grant.path).catch(() => null);
    if (
      !stat ||
      stat.ino !== grant.ino ||
      stat.dev !== grant.dev ||
      !stat.isDirectory() ||
      (await realpath(grant.path)) !== grant.path
    )
      throw new IntegrationFailure('项目目录已更改，请重新选择。');
    return { adapter, project: grant.path };
  }
  private async discover(adapter: SkillFramework, project?: string) {
    try {
      return await adapter.discover(project);
    } catch (error) {
      throw new IntegrationFailure(
        error instanceof Error ? error.message : '框架扫描失败，请重试。',
        503
      );
    }
  }
  private async linkedState(adapter: SkillFramework, project: string | undefined, target: string) {
    const rows = await this.discover(adapter, project);
    for (const row of rows) {
      if ((await realpath(dirname(row.path)).catch(() => null)) === target)
        return row.enabled ? 'installed' : 'disabled';
    }
    return 'unconfirmed';
  }
  private sourceKey(framework: string, skill: FrameworkSkill) {
    return fingerprint(
      JSON.stringify([
        framework,
        skill.pluginId ?? null,
        skill.scope,
        skill.pluginId ? skill.name : skill.path
      ])
    );
  }
  async scan(owner: LocalActor, framework: string, projectId?: string) {
    const { adapter, project } = await this.context(owner, framework, projectId);
    const skills = await this.discover(adapter, project);
    const installed = await this.plugins().listInstallations(pluginActor(owner));
    const imports = (
      await this.db.query('SELECT * FROM framework_plugin_imports WHERE owner=? AND framework=?', [
        owner.ownerId,
        framework
      ])
    ).rows;
    const exportRoot = join(await realpath(this.data), 'framework-skills') + sep;
    const pluginTargets = new Set(
      (await this.recordedLinks(owner))
        .filter((link) => !link.skillId && !isLocalSkillPackage(link.packageKey))
        .map((link) => link.target)
    );
    const names = new Set<string>();
    const result = [];
    for (const skill of skills) {
      const key = this.sourceKey(framework, skill);
      if (names.has(key)) continue;
      names.add(key);
      const source = await realpath(dirname(skill.path)).catch(() => '');
      const managed = source.startsWith(exportRoot);
      if (managed && pluginTargets.has(source)) continue;
      const versions = imports.filter(
        (r) =>
          r.source === key &&
          installed.some(
            (i) =>
              i.installation.id === r.installation_id &&
              i.revision.packageId === r.package_id &&
              i.installation.observedState !== 'tombstoned'
          )
      );
      let state = managed ? 'exported' : 'available';
      if (!source) state = 'unavailable';
      else if (!managed && versions.length) {
        try {
          const digest = inventoryDigest(await skillSnapshot(source));
          state = versions.some((r) => r.digest === digest) ? 'installed' : 'updated';
        } catch {
          state = 'unavailable';
        }
      }
      result.push({
        key,
        name: skill.name,
        description: skill.description,
        scope: skill.scope,
        pluginId: skill.pluginId ?? null,
        path: skill.path,
        enabled: skill.enabled,
        state
      });
    }
    return result;
  }
  private async recordedLinks(owner: LocalActor) {
    const { rows } = await this.db.query(
      'SELECT framework,destination,target,package_id,package_key FROM framework_plugin_links WHERE owner=? ORDER BY framework,destination',
      [owner.ownerId]
    );
    return rows.map((row) => ({
      framework: String(row.framework),
      destination: String(row.destination),
      target: String(row.target),
      packageKey: String(row.package_key),
      sourceVersion: String(row.package_id),
      skillId: String(row.package_key).startsWith('skill:')
        ? String(row.package_key).slice(5)
        : undefined,
      key: fingerprint(JSON.stringify([row.framework, row.destination, row.target, row.package_id]))
    }));
  }
  async links(owner: LocalActor) {
    const links = [];
    for (const row of await this.recordedLinks(owner)) {
      if ((await readlink(row.destination).catch(() => null)) !== row.target) continue;
      links.push({
        key: row.key,
        framework: this.frameworks.find((f) => f.key === row.framework)?.label ?? row.framework,
        name: basename(row.destination),
        destination: row.destination,
        ...(row.skillId
          ? { skillId: row.skillId }
          : { packageKey: row.packageKey, sourceVersion: row.sourceVersion })
      });
    }
    return links;
  }
  async unlinkRecorded(owner: LocalActor, key: string) {
    const row = (await this.recordedLinks(owner)).find((link) => link.key === key);
    if (!row) throw new IntegrationFailure('链接已更改，请重新扫描。');
    return this.db.coordinate('framework-skill-link:' + row.destination, async () => {
      const current = (await this.recordedLinks(owner)).some((link) => link.key === key);
      const parent = dirname(row.destination);
      const userDirectory = this.frameworks.find((f) => f.key === row.framework)?.destination();
      // A trusted user home can itself be an alias, such as /var on macOS.
      // Project roots are canonicalized by pick(). Nested directory links are never followed.
      const expectedParent =
        userDirectory && parent === join(userDirectory.base, ...userDirectory.directories)
          ? join(await realpath(userDirectory.base), ...userDirectory.directories)
          : parent;
      if (
        !current ||
        (await realpath(parent).catch(() => null)) !== expectedParent ||
        (await readlink(row.destination).catch(() => null)) !== row.target
      )
        throw new IntegrationFailure('链接已更改，请重新扫描。');
      await unlink(row.destination);
      await this.db.query(
        'DELETE FROM framework_plugin_links WHERE owner=? AND framework=? AND destination=? AND target=?',
        [owner.ownerId, row.framework, row.destination, row.target]
      );
      return { removed: true };
    });
  }
  /** Previously exported directories remain readable until the owner explicitly unlinks them. */
  async previousLinks(owner: LocalActor, framework: string, projectId?: string) {
    const { adapter, project } = await this.context(owner, framework, projectId);
    const { base, directories } = adapter.destination(project);
    const parent = join(base, ...directories);
    const records = (
      await this.db.query(
        'SELECT destination,target FROM framework_skill_links WHERE owner=? AND framework=?',
        [owner.ownerId, framework]
      )
    ).rows;
    const result = [];
    for (const row of records) {
      const path = String(row.destination);
      if (dirname(path) === parent && (await readlink(path).catch(() => null)) === row.target)
        result.push({ key: fingerprint(path), name: basename(path) });
    }
    return result;
  }
  async removePrevious(owner: LocalActor, framework: string, key: string, projectId?: string) {
    const { adapter, project } = await this.context(owner, framework, projectId);
    const { base, directories } = adapter.destination(project);
    const row = (await this.previousLinks(owner, framework, projectId)).find(
      (link) => link.key === key
    );
    if (!row) throw new IntegrationFailure('链接已更改，请重新扫描。');
    await realDirectory(base, ...directories);
    const path = join(base, ...directories, row.name);
    return this.db.coordinate('framework-skill-link:' + path, async () => {
      const saved = (
        await this.db.query(
          'SELECT target FROM framework_skill_links WHERE owner=? AND framework=? AND destination=?',
          [owner.ownerId, framework, path]
        )
      ).rows[0];
      if (!saved || (await readlink(path).catch(() => null)) !== saved.target)
        throw new IntegrationFailure('链接已更改，请重新扫描。');
      await unlink(path);
      await this.db.query(
        'DELETE FROM framework_skill_links WHERE owner=? AND framework=? AND destination=? AND target=?',
        [owner.ownerId, framework, path, saved.target]
      );
      return { removed: true };
    });
  }
  async import(owner: LocalActor, framework: string, key: string, projectId?: string) {
    return this.db.coordinate('framework-skill-import:' + owner.ownerId + key, async () => {
      const { adapter, project } = await this.context(owner, framework, projectId);
      const row = (await this.discover(adapter, project)).find(
        (s) => this.sourceKey(framework, s) === key
      );
      if (!row) throw new IntegrationFailure('技能清单已更改，请重新扫描。');
      const path = await realpath(dirname(row.path));
      const data = await realpath(this.data);
      if (path === data || path.startsWith(data + sep))
        throw new IntegrationFailure('此技能由 KeeCo 管理。');
      const files = await skillSnapshot(path),
        digest = inventoryDigest(files);
      const supply = skillPluginSupply(
        files.files.map((file) => ({
          path: file.path,
          content: Buffer.from(file.base64, 'base64')
        })),
        framework + ':' + key
      );
      const service = this.plugins(),
        actor = pluginActor(owner);
      const versions = (await service.listRevisions(actor)).filter(
        (r) => r.packageKey === supply.packageKey
      );
      const revision =
        versions.find((r) => r.digest === supply.digest) ??
        (await service.importPackage(
          actor,
          supply,
          newEntityId(),
          versions[0]?.digest ?? null,
          undefined,
          { channel: 'framework', source: framework }
        ));
      const previous = (await service.listInstallations(actor)).find(
        ({ installation, revision: rev }) =>
          rev.packageKey === supply.packageKey &&
          installation.scopeKind === 'user' &&
          installation.scopeId === owner.userId &&
          installation.observedState !== 'tombstoned'
      );
      let installation =
        previous?.installation ??
        (await service.install(actor, {
          packageId: revision.packageId,
          idempotencyKey: newEntityId(),
          scopeKind: 'user',
          scopeId: owner.userId
        }));
      if (installation.packageId !== revision.packageId) {
        installation = await service.upgrade(
          actor,
          installation.id,
          installation.controlVersion,
          revision.packageId
        );
        if (installation.packageId !== revision.packageId)
          throw new IntegrationFailure('旧版本仍有会话在使用，请稍后重试。');
      }
      await this.db.query(
        'INSERT OR IGNORE INTO framework_plugin_imports(owner,framework,source,scope,plugin,digest,package_id,installation_id,path) VALUES(?,?,?,?,?,?,?,?,?)',
        [
          owner.ownerId,
          framework,
          key,
          row.scope,
          row.pluginId ?? null,
          digest,
          revision.packageId,
          installation.id,
          row.path
        ]
      );
      if (
        (!previous ||
          previous.installation.desiredState === 'enabled' ||
          installation.controlVersion === 1) &&
        installation.observedState === 'installed_disabled'
      )
        installation = await service.enable(actor, installation.id, installation.controlVersion);
      return { installation, packageId: revision.packageId, packageKey: revision.packageKey };
    });
  }
  async installationOrigins(owner: LocalActor) {
    const { rows } = await this.db.query(
      'SELECT installation_id,package_id,framework,plugin FROM framework_plugin_imports WHERE owner=?',
      [owner.ownerId]
    );
    return rows.map((row) => ({
      installationId: String(row.installation_id),
      packageId: String(row.package_id),
      label: [
        this.frameworks.find((f) => f.key === row.framework)?.label ?? row.framework,
        row.plugin
      ]
        .filter(Boolean)
        .join(' · ')
    }));
  }
  async origin(owner: LocalActor, packageId: string) {
    return (
      (
        await this.db.query(
          'SELECT framework,scope,plugin,path FROM framework_plugin_imports WHERE owner=? AND package_id=?',
          [owner.ownerId, packageId]
        )
      ).rows[0] ?? null
    );
  }
  async link(
    owner: LocalActor,
    framework: string,
    packageId: string,
    componentKey: string,
    action: 'status' | 'install' | 'remove',
    projectId?: string
  ) {
    const actor = pluginActor(owner),
      service = this.plugins();
    const release = (await service.listRevisions(actor)).find((r) => r.packageId === packageId);
    if (!release) throw new IntegrationFailure('技能版本不可用。', 404);
    if (componentKey.startsWith('builtin.')) {
      const skills = this.skills?.();
      if (!skills || !this.ensureBuiltin) throw new IntegrationFailure('技能服务暂不可用。', 503);
      const source = await builtinSkillSource(
        {
          skills,
          artifacts: artifactsSkillAccess(this.artifacts),
          ...(action === 'install'
            ? { ensure: (packageKey) => this.ensureBuiltin!(packageKey, actor, packageId) }
            : {})
        },
        owner,
        release,
        componentKey
      );
      return this.linkSource(
        owner,
        framework,
        projectId,
        action,
        release.packageKey,
        source.revisionId,
        source.name,
        async () => {
          await service.assertAction(actor, 'install', {
            packageId,
            packageKey: release.packageKey,
            scopeKind: 'user',
            scopeId: owner.userId
          });
          if (!source.files) throw new IntegrationFailure('技能版本不可用。', 404);
          return source.files();
        }
      );
    }
    const declared = release.components.find(
      (c) => c.kind === 'agent-skill' && c.id === componentKey
    );
    const name = declared?.name ?? /^skill:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(componentKey)?.[1];
    if (!name) throw new IntegrationFailure('技能版本不可用。', 404);
    const prefix = 'skills/' + name + '/';
    const entry = prefix + 'SKILL.md';
    const component =
      declared ??
      (!release.manifestIndex &&
        release.components.find((c) => c.kind === 'bundle-host' && c.assetPaths.includes(entry)));
    if (!component || (declared && declared.descriptor.path !== entry))
      throw new IntegrationFailure('技能版本不可用。', 404);
    return this.linkSource(
      owner,
      framework,
      projectId,
      action,
      release.packageKey,
      packageId,
      name,
      async () => {
        await service.assertAction(actor, 'install', {
          packageId,
          packageKey: release.packageKey,
          scopeKind: 'user',
          scopeId: owner.userId
        });
        const files = [];
        for (const asset of release.assets.filter(
          (asset) => component.assetPaths.includes(asset.path) && asset.path.startsWith(prefix)
        )) {
          const { record, stream } = await this.artifacts.open(actor.tenantId, asset.artifactId);
          if (record.sizeBytes !== asset.sizeBytes || record.digest !== asset.digest)
            throw new IntegrationFailure('技能资源已更改。');
          const chunks: Uint8Array[] = [];
          let bytes = 0;
          for await (const chunk of stream) {
            bytes += chunk.byteLength;
            if (bytes > asset.sizeBytes) throw new IntegrationFailure('技能资源已更改。');
            chunks.push(chunk);
          }
          const content = Buffer.concat(chunks);
          if (
            bytes !== asset.sizeBytes ||
            'sha256:' + createHash('sha256').update(content).digest('hex') !== asset.digest
          )
            throw new IntegrationFailure('技能资源已更改。');
          if (!declared && asset.path === entry) {
            try {
              parseAgentSkill(content, name);
            } catch {
              throw new IntegrationFailure('技能入口不是有效的 SKILL.md。');
            }
          }
          files.push({ path: asset.path.slice(prefix.length), base64: content.toString('base64') });
        }
        return files;
      }
    );
  }

  async linkAuthored(
    owner: LocalActor,
    framework: string,
    skillId: string,
    revisionId: string,
    action: 'status' | 'install' | 'remove',
    projectId?: string
  ) {
    const source = await authoredSkillSource(this.skills?.(), owner, skillId, revisionId);
    if (!source.portable) return { state: 'keeco-only' };
    return this.linkSource(
      owner,
      framework,
      projectId,
      action,
      `skill:${skillId}`,
      revisionId,
      source.name,
      source.files
    );
  }

  private async linkSource(
    owner: LocalActor,
    framework: string,
    projectId: string | undefined,
    action: 'status' | 'install' | 'remove',
    sourceKey: string,
    revisionId: string | null,
    name: string,
    readFiles: () => Promise<{ path: string; base64: string }[]>
  ) {
    const { adapter, project } = await this.context(owner, framework, projectId);
    const destination = adapter.destination(project);
    const path = join(destination.base, ...destination.directories, name);
    return this.db.coordinate('framework-skill-link:' + path, async () => {
      const saved = (
        await this.db.query(
          'SELECT * FROM framework_plugin_links WHERE owner=? AND framework=? AND destination=?',
          [owner.ownerId, framework, path]
        )
      ).rows[0];
      const actual = await readlink(path).catch((e) => {
        if (missing(e)) return null;
        if ((e as NodeJS.ErrnoException).code === 'EINVAL') return '';
        throw e;
      });
      const owned = !!saved && saved.target === actual && saved.package_key === sourceKey;
      const previous =
        actual &&
        !owned &&
        (
          await this.db.query(
            'SELECT 1 FROM framework_skill_links WHERE owner=? AND framework=? AND destination=? AND target=?',
            [owner.ownerId, framework, path, actual]
          )
        ).rows.length > 0;
      const state =
        actual === null
          ? 'available'
          : owned
            ? saved.package_id === revisionId
              ? 'installed'
              : 'other-version'
            : previous
              ? 'previous'
              : 'conflict';
      if (action === 'status') {
        if (state !== 'installed') return { state };
        return {
          state: await this.linkedState(adapter, project, String(saved!.target)).catch(
            () => 'unconfirmed'
          )
        };
      }

      if (action === 'remove') {
        if (actual !== null) {
          if (!owned && !previous)
            throw new IntegrationFailure('该位置已被其他技能占用，无法移除。');
          await realDirectory(destination.base, ...destination.directories);
          if ((await readlink(path).catch(() => null)) !== actual)
            throw new IntegrationFailure('链接已更改，请重新扫描。');
          await unlink(path);
          if (previous)
            await this.db.query(
              'DELETE FROM framework_skill_links WHERE owner=? AND framework=? AND destination=? AND target=?',
              [owner.ownerId, framework, path, actual]
            );
        }
        await this.db.query(
          'DELETE FROM framework_plugin_links WHERE owner=? AND framework=? AND destination=? AND package_key=?',
          [owner.ownerId, framework, path, sourceKey]
        );
        return { state: 'available' };
      }
      if (!revisionId) throw new IntegrationFailure('技能版本不可用。', 404);
      if (state === 'conflict' || state === 'other-version' || state === 'previous')
        throw new IntegrationFailure('同名技能已存在，请先检查或移除已有链接。');
      if (actual === null) await this.discover(adapter, project);
      await realDirectory(destination.base, ...destination.directories);
      const files = await readFiles();
      if (!files.some((f) => f.path === 'SKILL.md'))
        throw new IntegrationFailure('找不到技能入口。');
      const snapshot = await realDirectory(
        this.data,
        'framework-skills',
        owner.ownerId,
        revisionId
      );
      const target = await materialize(snapshot, name, { files });
      if (actual === null) {
        await this.db.query(
          'INSERT OR REPLACE INTO framework_plugin_links(owner,framework,destination,target,package_key,package_id) VALUES(?,?,?,?,?,?)',
          [owner.ownerId, framework, path, target, sourceKey, revisionId]
        );
        try {
          await symlink(target, path, directoryLinkType());
        } catch (e) {
          const guidance = linkSetupGuidance(e, directoryLinkType());
          if (guidance) throw new IntegrationFailure(guidance);
          if (
            (e as NodeJS.ErrnoException).code !== 'EEXIST' ||
            (await readlink(path).catch(() => null)) !== target
          )
            throw new IntegrationFailure('同名技能已存在，请检查目标目录。');
        }
      }
      return { state: await this.linkedState(adapter, project, target).catch(() => 'unconfirmed') };
    });
  }
}

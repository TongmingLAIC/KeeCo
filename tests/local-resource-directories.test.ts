import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { officeThemePackage } from '@keeco/office-kernel';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('indexes the four desktop resource roots, follows Finder moves and restores the index at startup', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'keeco-resource-directories-'));
  const root = join(temporary, 'profile');
  const key = randomBytes(32);
  const config = configSchema.parse({
    personal: { dataRoot: root },
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_resources'
    },
    artifacts: { directory: join(temporary, 'blobs') },
    logging: { level: 'silent' }
  });
  const start = () =>
    startPersonalLocal(config, {
      hostProfile: 'desktop',
      admissionRuns: true,
      userTerminalHome: join(temporary, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available',
        historical: async () => null,
        current: async () => ({ keyId: 'isolated', key }),
        close: async () => {}
      }
    });
  let host = await start();
  try {
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_resources=${boot.token}`
    };
    const get = (url: string) => host.app.inject({ url, headers });
    const post = (url: string, payload: Record<string, unknown>) =>
      host.app.inject({ url, method: 'POST', headers, payload });
    const diskAgent = await post('/api/v1/agents', {
      name: 'Studio draft',
      idempotencyKey: 'studio'
    });
    expect(diskAgent.statusCode, diskAgent.body).toBe(201);
    const draft = await get(`/api/v1/agents/draft?agentId=${diskAgent.json().id}`);
    expect(draft.statusCode, draft.body).toBe(200);
    const appSkill = await post('/api/v1/skill', {
      key: 'studio-skill',
      name: 'Studio skill',
      instruction: '核对条目后再汇总。'
    });
    expect(appSkill.statusCode, appSkill.body).toBe(201);
    const fork = draft.json().spec;
    fork.metadata.name = 'Finder agent';
    const plugin = {
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'disk-indexed-plugin',
      description: 'A local fixture',
      version: '1.0.0'
    };
    const write = async (relative: string, bytes: string | Uint8Array) => {
      await mkdir(join(root, ...relative.split('/').slice(0, -1)), { recursive: true });
      await writeFile(join(root, relative), bytes);
    };
    await write('templates/Desk/Finder.pptx', officeThemePackage('briefing'));
    await write(
      'skills/finder-skill/SKILL.md',
      '---\nname: finder-skill\ndescription: 汇总说明\n---\n先核对，再汇总。\n'
    );
    await write('agents/folder/finder.agent.json', JSON.stringify(fork));
    await write('plugins/finder/plugin.json', JSON.stringify(plugin));

    type Row = { kind: string; resource_id: string; path: string; version: string; state: string };
    const indexed = () => {
      const db = new DatabaseSync(join(root, 'keeco.sqlite3'), { readOnly: true });
      try {
        return db
          .prepare('SELECT kind,resource_id,path,version,state FROM local_resource_files')
          .all() as Row[];
      } finally {
        db.close();
      }
    };
    const byPath = (path: string) => indexed().find((row) => row.path === path);
    const paths = [
      'Desk/Finder.pptx',
      'finder-skill/SKILL.md',
      'folder/finder.agent.json',
      'finder/plugin.json'
    ];
    await expect
      .poll(() => paths.map((path) => byPath(path)?.state), { timeout: 12000 })
      .toEqual(Array(4).fill('available'));
    const ids = Object.fromEntries(
      paths.map((path) => [byPath(path)!.kind, byPath(path)!.resource_id])
    );
    const template = await get('/api/v1/office/themes');
    expect(template.statusCode, template.body).toBe(200);
    expect(template.json().templates).toContainEqual(
      expect.objectContaining({ templateId: ids.templates, localPath: 'Desk/Finder.pptx' })
    );
    const skills = await get('/api/v1/skill');
    expect(skills.statusCode, skills.body).toBe(200);
    expect(skills.json().data).toContainEqual(
      expect.objectContaining({ id: ids.skills, localPath: 'finder-skill/SKILL.md' })
    );
    expect((await get('/api/v1/agents?mine=true')).json()).toContainEqual(
      expect.objectContaining({ id: ids.agents, localPath: 'folder/finder.agent.json' })
    );
    expect((await get('/api/v1/standard-plugins/packages')).json().packages).toContainEqual(
      expect.objectContaining({ packageId: ids.plugins, localPath: 'finder/plugin.json' })
    );
    expect((await get('/api/v1/standard-plugins/installations')).json()).not.toContainEqual(
      expect.objectContaining({ revision: expect.objectContaining({ packageId: ids.plugins }) })
    );
    expect(await readFile(join(root, 'skills', 'studio-skill', 'SKILL.md'), 'utf8')).toContain(
      '核对条目'
    );
    expect(
      JSON.parse(await readFile(join(root, 'agents', 'Studio draft', 'agent.json'), 'utf8')).kind
    ).toBe('Agent');
    const originalSkillVersion = byPath('finder-skill/SKILL.md')!.version;
    await write(
      'skills/finder-skill/SKILL.md',
      '---\nname: finder-skill\ndescription: 汇总说明\n---\n核对后列出新分类。\n'
    );
    await expect
      .poll(() => byPath('finder-skill/SKILL.md')?.version, { timeout: 8000 })
      .not.toBe(originalSkillVersion);
    const previousAgentVersion = byPath('folder/finder.agent.json')!.version;
    fork.metadata.name = 'Terminal agent';
    await write('agents/folder/finder.agent.json', JSON.stringify(fork));
    await expect
      .poll(() => byPath('folder/finder.agent.json')?.version, { timeout: 8000 })
      .not.toBe(previousAgentVersion);
    expect(byPath('folder/finder.agent.json')?.resource_id).toBe(ids.agents);
    await rename(
      join(root, 'templates', 'Desk', 'Finder.pptx'),
      join(root, 'templates', 'Renamed.pptx')
    );
    await rename(join(root, 'plugins', 'finder'), join(root, 'plugins', 'moved'));
    await expect
      .poll(() => byPath('Renamed.pptx')?.resource_id, { timeout: 8000 })
      .toBe(ids.templates);
    await expect
      .poll(() => byPath('moved/plugin.json')?.resource_id, { timeout: 8000 })
      .toBe(ids.plugins);
    const templateVersion = byPath('Renamed.pptx')!.version;
    await write('templates/Renamed.pptx', officeThemePackage('launch'));
    await expect
      .poll(() => byPath('Renamed.pptx')?.version, { timeout: 8000 })
      .not.toBe(templateVersion);
    expect(byPath('Renamed.pptx')?.resource_id).toBe(ids.templates);
    await write('plugins/moved/plugin.json', JSON.stringify({ ...plugin, version: '1.1.0' }));
    await expect
      .poll(
        () =>
          indexed().find(
            (row) =>
              row.path === 'moved/plugin.json' &&
              row.state === 'available' &&
              row.resource_id !== ids.plugins
          )?.resource_id,
        { timeout: 8000 }
      )
      .toBeTruthy();
    await rm(join(root, 'skills', 'finder-skill'), { recursive: true });
    await expect
      .poll(() => byPath('finder-skill/SKILL.md')?.state, { timeout: 8000 })
      .toBe('missing');
    expect((await get('/api/v1/skill')).json().data).not.toContainEqual(
      expect.objectContaining({ id: ids.skills })
    );
    await host.close();
    await rename(join(root, 'agents', 'folder'), join(root, 'agents', 'offline'));
    host = await start();
    await expect
      .poll(() => byPath('offline/finder.agent.json')?.resource_id, { timeout: 10000 })
      .toBe(ids.agents);
    await expect(readFile(join(root, 'skills', 'finder-skill', 'SKILL.md'))).rejects.toMatchObject({
      code: 'ENOENT'
    });
  } finally {
    await host.close();
    await rm(temporary, { recursive: true, force: true });
  }
}, 120000);

import { exploreData, type DataInvocation } from '@keeco/plugins/data';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { ComputeHost } from '@keeco/office';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { sqliteProjectFiles, sqliteProjects, SqlProjectMaterials } from '@keeco/plugins/sessions';
import { pptxEngine, type OfficeHost } from '@keeco/plugins/documents';
import { projectContextContributor } from '@keeco/execution-plane';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { localProjectContextSource } from '../apps/api/src/local-project-context.js';
import { localDataProjectFiles } from '@keeco/plugins/data/host/project-files';
import { validateRecordedDataSource } from '@keeco/plugins/data/host/source-consumption';
import { openUnifiedDataStore, openDataPublications } from './helpers/local-stores.js';

let runtime: PersonalLocalRuntime, root: string, folder: string;
let selectedFolder: string;
let actor: { tenantId: string; userId: string }, sessionId: string, projectId: string;
let headers: Record<string, string>;
let permit = true;
let ownerId: string;
const post = (url: string, payload: object) =>
  runtime.app.inject({ method: 'POST', url, headers, payload });
const readSource = (id = sessionId, cached = false) =>
  localDataProjectFiles({
    port: {
      files: runtime.runtime.context.workspaceFiles,
      target: (who, session) =>
        sqliteProjectFiles(runtime.runtime.context.sqliteDatabase).target(who, session),
      extract: (name, bytes, signal) =>
        runtime.runtime.context.office.extractFileText(name, bytes, signal),
      ...(cached
        ? {
            withCachedExtraction: <T>(
              task: Parameters<typeof runtime.runtime.context.office.withCachedFileText<T>>[0]
            ) => runtime.runtime.context.office.withCachedFileText(task)
          }
        : {})
    },
    actor,
    sessionId: id,
    subjectId: ownerId,
    signal: new AbortController().signal,
    authorize: async () => {
      if (!permit) throw new Error('capability_permission_denied');
    }
  });
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-data-')));
  folder = join(root, 'files');
  selectedFolder = folder;
  await mkdir(join(folder, '交流材料'), { recursive: true });
  await writeFile(
    join(folder, '交流材料', '首开.pptx'),
    pptxEngine.create('首开项目主要内容', '').document
  );
  const key = randomBytes(32);
  runtime = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_project_data'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'project-data-test',
        state: async () => 'available',
        current: async () => ({ keyId: 'project-data-test', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => selectedFolder
      }
    }
  );
  const login = await runtime.owners.bootstrap({
    ip: '127.0.0.1',
    userAgent: 'isolated-project-data'
  });
  headers = {
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: `isolated_project_data=${login.token}`
  };
  ownerId = login.owner.ownerId;
  actor = { tenantId: login.owner.tenantId, userId: login.owner.userId };
  const selection = (await post('/api/v1/projects/local-folder/choose', {})).json().selection;
  const result = await post('/api/v1/projects/local-folder/create', {
    name: '外部交流',
    commandKey: 'project-data',
    selectionToken: selection.token
  });
  expect(result.statusCode, result.body).toBe(200);
  projectId = result.json().project.id;
  const session = await runtime.runtime.context.personalLocalSessions.store.createSession({
    sessionId: newEntityId(),
    tenantId: actor.tenantId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId: actor.userId,
    title: '首开PPT内容',
    now: new Date(),
    management: { commandKey: 'project-data-session', projectId }
  });
  sessionId = session.id;
});
afterAll(async () => {
  await runtime?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

it('supplies project context without inlining or reading the folder and keeps shared participants out', async () => {
  const db = runtime.runtime.context.sqliteDatabase;
  const projects = sqliteProjects(db);
  const source = localProjectContextSource({
    projects,
    files: sqliteProjectFiles(db),
    materials: new SqlProjectMaterials(projects)
  });
  const context = await source(actor, sessionId);
  expect(context).toMatchObject({
    projectId,
    name: '外部交流',
    materials: [],
    files: {
      storage: 'local-folder',
      folderRevision: 0,
      instructions: expect.not.stringContaining('project.files.')
    }
  });
  expect(JSON.stringify(context)).not.toContain(folder);
  expect(JSON.stringify(context)).not.toContain('首开.pptx');
  expect(await source({ ...actor, userId: newEntityId() }, sessionId)).toBeNull();
  expect(await source(actor, newEntityId())).toBeNull();
  const contributor = projectContextContributor(source);
  const request = {
    runId: newEntityId(),
    sessionId,
    scope: { tenantId: actor.tenantId, workspaceId: 'default' },
    principal: {
      tenantId: actor.tenantId,
      workspaceId: 'default',
      subject: { kind: 'user' as const, id: actor.userId },
      source: 'http-session' as const,
      delegatedBy: null
    }
  };
  const content = (await contributor.contribute(request))!;
  await contributor.validate!(request, content);
  await db.query('UPDATE projects SET folder_revision=folder_revision+1 WHERE id=?', [projectId]);
  await expect(contributor.validate!(request, content)).rejects.toThrow(
    'project_context_changed_during_assembly'
  );
});

it('discovers a nested real PPTX and parses it without creating or uploading an attachment', async () => {
  const files = runtime.runtime.context.workspaceFiles;
  expect((await files.list(actor, projectId)).entries).toContainEqual(
    expect.objectContaining({ name: '交流材料', kind: 'directory' })
  );
  expect((await files.list(actor, projectId, '交流材料')).entries).toContainEqual(
    expect.objectContaining({ name: '首开.pptx', kind: 'file' })
  );
  const data = readSource();
  const result = await data.read('交流材料/首开.pptx');
  expect(result.text).toContain('首开项目主要内容');
  expect(result.source).toMatchObject({
    resource: { owner: 'project-file' },
    extraction: { parserVersion: 'office-inspect-v2' },
    readMode: 'conditional'
  });
  expect(result.source.resource.kind === 'keeco' && result.source.resource.entityId).toMatch(
    /^[0-9a-f-]{14}7[0-9a-f-]{21}$/
  );
  expect(await data.fromSource(result.source)).toEqual(result);
  expect(await readSource(newEntityId()).visible(result.source)).toBe(false);
  await expect(readSource(newEntityId()).fromSource(result.source)).rejects.toThrow(
    'project_session_required'
  );
  permit = false;
  await expect(data.fromSource(result.source)).rejects.toThrow('capability_permission_denied');
  permit = true;
  await writeFile(
    join(folder, '交流材料', '首开.pptx'),
    pptxEngine.create('新的内容', '').document
  );
  await expect(data.fromSource(result.source)).rejects.toThrow('data_source_changed');
  expect((await data.read('交流材料/首开.pptx')).text).toContain('新的内容');
});

it('reuses parsed project bytes while enforcing the current grant on every read', async () => {
  const name = '交流材料/缓存验收.pptx';
  await writeFile(join(folder, name), pptxEngine.create('相同内容只解析一次', '').document);
  // Counts the actual Office worker; it keeps its original implementation.
  const dispatches = vi.spyOn(ComputeHost.prototype, 'run');
  try {
    const data = readSource();
    const first = await data.read(name);
    expect(first.text).toContain('相同内容只解析一次');
    expect(await data.fromSource(first.source)).toEqual(first);
    expect(await readSource().read(name)).toEqual(first);
    expect(dispatches).toHaveBeenCalledTimes(1);
    permit = false;
    await expect(data.fromSource(first.source)).rejects.toThrow('capability_permission_denied');
    expect(dispatches).toHaveBeenCalledTimes(1);
  } finally {
    permit = true;
    dispatches.mockRestore();
  }
});

it('rechecks original project source content and invocation scope before later consumption', async () => {
  const path = '交流材料/来源复验.txt';
  await writeFile(join(folder, path), 'original source');
  const data = readSource();
  const original = await data.read(path);
  const invocation: DataInvocation = {
    subjectId: ownerId,
    sessionId,
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: 'sha256:' + 'a'.repeat(64),
    signal: new AbortController().signal
  };
  await expect(data.resources.validateRead!(invocation, original.source)).resolves.toBeUndefined();
  await writeFile(join(folder, path), 'changed source');
  await expect(data.resources.validateRead!(invocation, original.source)).rejects.toThrow(
    'data_source_changed'
  );
  const current = await data.read(path);
  await expect(data.resources.validateRead!(invocation, current.source)).resolves.toBeUndefined();
  for (const changed of [
    { ...invocation, subjectId: newEntityId() },
    { ...invocation, sessionId: newEntityId() }
  ]) {
    await expect(data.resources.read(changed, current.source)).rejects.toThrow(
      'data_project_source_scope_invalid'
    );
    await expect(data.resources.validateRead!(changed, current.source)).rejects.toThrow(
      'data_project_source_scope_invalid'
    );
  }
  const canceled = new AbortController();
  canceled.abort(new Error('original invocation canceled'));
  await expect(
    data.resources.validateRead!({ ...invocation, signal: canceled.signal }, current.source)
  ).rejects.toThrow('original invocation canceled');
});

it('revalidates cached PPTX extraction against one fresh authorized file read', async () => {
  const path = 'cached-proof.pptx';
  await writeFile(join(folder, path), pptxEngine.create('Fresh source proof', '').document);
  const data = readSource(sessionId, true);
  const original = await data.read(path);
  const invocation: DataInvocation = {
    subjectId: ownerId,
    sessionId,
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: 'sha256:' + 'a'.repeat(64),
    signal: new AbortController().signal
  };
  const reads = vi.spyOn(runtime.runtime.context.workspaceFiles, 'readBytes');
  try {
    await data.resources.validateRead!(invocation, original.source);
    expect(reads).toHaveBeenCalledTimes(1);
    permit = false;
    await expect(data.resources.validateRead!(invocation, original.source)).rejects.toThrow(
      'capability_permission_denied'
    );
    expect(reads).toHaveBeenCalledTimes(1);
    permit = true;
    for (const extraction of [
      { ...original.source.extraction!, digest: 'sha256:' + '0'.repeat(64) },
      { ...original.source.extraction!, parserVersion: 'untrusted-parser' }
    ]) {
      await expect(
        data.resources.validateRead!(invocation, { ...original.source, extraction })
      ).rejects.toThrow('data_source_changed');
    }
    await expect(
      data.resources.validateRead!({ ...invocation, subjectId: newEntityId() }, original.source)
    ).rejects.toThrow('data_project_source_scope_invalid');
    await writeFile(join(folder, path), pptxEngine.create('Changed source', '').document);
    await expect(data.resources.validateRead!(invocation, original.source)).rejects.toThrow(
      'data_source_changed'
    );
  } finally {
    permit = true;
    reads.mockRestore();
  }
});

it.each([
  ['cached', 'grant'],
  ['cached', 'project'],
  ['live', 'grant'],
  ['live', 'project']
] as const)(
  'rejects %s source consumption when %s changes during the final file read and recovers after restoration',
  async (mode, change) => {
    const path = `source-tail-${mode}-${change}.pptx`;
    await writeFile(join(folder, path), pptxEngine.create('Original cached source', '').document);
    const data = readSource(sessionId, true);
    const original = await data.read(path);
    const invocation: DataInvocation = {
      subjectId: ownerId,
      sessionId,
      operationId: newEntityId(),
      installationId: newEntityId(),
      releaseDigest: 'sha256:' + 'a'.repeat(64),
      signal: new AbortController().signal
    };
    let nextProjectId = projectId;
    if (change === 'project') {
      selectedFolder = join(root, `source-tail-project-${mode}`);
      try {
        await mkdir(selectedFolder);
        const selection = (await post('/api/v1/projects/local-folder/choose', {})).json().selection;
        const created = await post('/api/v1/projects/local-folder/create', {
          name: 'Cache tail project',
          commandKey: `source-tail-project-${mode}`,
          selectionToken: selection.token
        });
        expect(created.statusCode, created.body).toBe(200);
        nextProjectId = created.json().project.id;
      } finally {
        selectedFolder = folder;
      }
    }
    const files = runtime.runtime.context.workspaceFiles;
    const read = files.readBytes.bind(files);
    let reads = 0;
    const changed = vi.spyOn(files, 'readBytes').mockImplementation(async (...args) => {
      const found = await read(...args);
      if (++reads === (mode === 'cached' ? 1 : 2)) {
        if (change === 'grant') permit = false;
        else
          await runtime.runtime.context.sqliteDatabase.query(
            'UPDATE project_sessions SET project_id=? WHERE session_id=?',
            [nextProjectId, sessionId]
          );
      }
      return found;
    });
    const consume = () =>
      mode === 'cached'
        ? data.resources.validateRead!(invocation, original.source)
        : data.resources.read(invocation, original.source);
    try {
      await expect(consume()).rejects.toThrow(
        change === 'grant' ? 'capability_permission_denied' : 'data_project_changed'
      );
      expect(changed).toHaveBeenCalledTimes(mode === 'cached' ? 1 : 2);
    } finally {
      changed.mockRestore();
      permit = true;
      await runtime.runtime.context.sqliteDatabase.query(
        'UPDATE project_sessions SET project_id=? WHERE session_id=?',
        [projectId, sessionId]
      );
    }
    await expect(consume()).resolves.toEqual(mode === 'cached' ? undefined : original.text);
  }
);

it('checks only actual cached parser output and expires retained lookup callbacks', async () => {
  const path = 'cold-proof.pptx';
  await writeFile(join(folder, path), pptxEngine.create('Cold parser proof', '').document);
  const original = await runtime.runtime.context.workspaceFiles.readBytes(actor, projectId, path);
  const office = runtime.runtime.context.office;
  type Lookup = Parameters<Parameters<OfficeHost['withCachedFileText']>[0]>[0];
  let retained: Lookup | undefined;
  expect(
    await office.withCachedFileText(async (lookup) => {
      retained = lookup;
      return lookup(path, original.bytes);
    })
  ).toBeUndefined();
  expect(() => retained!(path, original.bytes)).toThrow('office_unavailable');
  const parsed = await office.extractFileText(path, original.bytes);
  await office.withCachedFileText(async (lookup) => {
    const cached = lookup(path, original.bytes)!;
    expect(cached).toEqual(parsed);
    cached.text = 'caller mutation';
    expect(lookup(path, original.bytes)).toEqual(parsed);
    expect(lookup('other.pdf', original.bytes)).toBeUndefined();
    expect(lookup(path, Uint8Array.of(1, 2, 3))).toBeUndefined();
  });
});

it('rejects a replaced project file identity even when its path, bytes and revision match', async () => {
  const path = 'identity.txt';
  await writeFile(join(folder, path), 'same contents');
  const data = readSource();
  const original = await data.read(path);
  const files = runtime.runtime.context.workspaceFiles;
  const resolve = files.sourcePath.bind(files);
  const changed = vi.spyOn(files, 'sourcePath').mockImplementationOnce(async (...args) => {
    const found = await resolve(...args);
    await runtime.runtime.context.sqliteDatabase.query(
      'UPDATE local_code_files SET id=? WHERE id=?',
      [newEntityId(), args[2]]
    );
    return found;
  });
  try {
    await expect(data.fromSource(original.source)).rejects.toThrow('data_source_changed');
  } finally {
    changed.mockRestore();
  }
});

it('keeps the original project while resolving a source across a session rebind', async () => {
  const path = 'same.txt';
  await writeFile(join(folder, path), 'same contents');
  const data = readSource();
  const original = await data.read(path);
  selectedFolder = join(root, 'second');
  await mkdir(selectedFolder);
  await writeFile(join(selectedFolder, path), 'same contents');
  let restore = () => {};
  try {
    const selection = (await post('/api/v1/projects/local-folder/choose', {})).json().selection;
    const created = await post('/api/v1/projects/local-folder/create', {
      name: 'Second project',
      commandKey: 'project-source-rebind',
      selectionToken: selection.token
    });
    expect(created.statusCode, created.body).toBe(200);
    const files = runtime.runtime.context.workspaceFiles;
    const resolve = files.sourcePath.bind(files);
    const changed = vi.spyOn(files, 'sourcePath').mockImplementationOnce(async (...args) => {
      const found = await resolve(...args);
      await runtime.runtime.context.sqliteDatabase.query(
        'UPDATE project_sessions SET project_id=? WHERE session_id=?',
        [created.json().project.id, sessionId]
      );
      return found;
    });
    restore = () => changed.mockRestore();
    await expect(data.fromSource(original.source)).rejects.toThrow('data_project_changed');
  } finally {
    restore();
    selectedFolder = folder;
    await runtime.runtime.context.sqliteDatabase.query(
      'UPDATE project_sessions SET project_id=? WHERE session_id=?',
      [projectId, sessionId]
    );
  }
});

it('rejects a retained source replaced during its current owner read', async () => {
  const path = 'retained-identity.txt';
  await writeFile(join(folder, path), 'same contents');
  const data = readSource();
  const original = await data.read(path);
  const files = runtime.runtime.context.workspaceFiles;
  const read = files.readBytes.bind(files);
  const changed = vi.spyOn(files, 'readBytes').mockImplementationOnce(async (...args) => {
    const found = await read(...args);
    await runtime.runtime.context.sqliteDatabase.query(
      'UPDATE local_code_files SET id=? WHERE id=?',
      [newEntityId(), found.fileId]
    );
    return found;
  });
  try {
    await expect(
      data.resources.authorizeRead!(
        {
          subjectId: ownerId,
          sessionId,
          operationId: newEntityId(),
          installationId: newEntityId(),
          releaseDigest: 'sha256:' + 'a'.repeat(64),
          signal: new AbortController().signal
        },
        original.source
      )
    ).rejects.toThrow('项目来源文件不存在或不可访问');
  } finally {
    changed.mockRestore();
  }
});

it('reads a frozen project publication after editing without relaxing live source checks', async () => {
  const path = 'frozen-project.txt';
  await writeFile(join(folder, path), 'Original project content');
  const project = readSource();
  const original = await project.read(path);
  const invocation: DataInvocation = {
    subjectId: ownerId,
    sessionId,
    operationId: newEntityId(),
    installationId: newEntityId(),
    releaseDigest: 'sha256:' + 'a'.repeat(64),
    signal: new AbortController().signal
  };
  const db = runtime.runtime.context.sqliteDatabase;
  const data = await openUnifiedDataStore(db, project.resources, {}, { authorize: async () => {} });
  const stored = await data.store(invocation, original.source, 'document', null, path);
  const publications = await openDataPublications(db, data);
  const prepared = (await publications.call(invocation, 'data.workspace.prepare', {
    generationIds: [stored.generationId]
  })) as { buildId: string };
  const published = (await publications.call(invocation, 'data.workspace.publish', {
    buildId: prepared.buildId
  })) as { id: string };
  const read = (await publications.call(invocation, 'data.read.begin', {})) as { readId: string };
  await writeFile(join(folder, path), 'Changed project content');
  const pinned = await publications.reader(invocation, read.readId);
  expect(
    await exploreData(pinned.view, invocation, 'data.read', { generationId: stored.generationId })
  ).toMatchObject({ text: 'Original project content' });
  await expect(project.resources.read(invocation, original.source)).rejects.toThrow(
    'data_source_changed'
  );
  await expect(
    validateRecordedDataSource(db, project.resources, invocation, original.source, {
      readId: read.readId
    })
  ).resolves.toBeUndefined();
  for (const retained of [{ buildId: prepared.buildId }, { revisionId: published.id }]) {
    await expect(
      validateRecordedDataSource(db, project.resources, invocation, original.source, retained)
    ).resolves.toBeUndefined();
  }
  permit = false;
  try {
    await expect(pinned.view.list(invocation)).rejects.toThrow('capability_permission_denied');
    await expect(
      validateRecordedDataSource(db, project.resources, invocation, original.source, {
        readId: read.readId
      })
    ).rejects.toThrow('capability_permission_denied');
    for (const retained of [{ buildId: prepared.buildId }, { revisionId: published.id }]) {
      await expect(
        validateRecordedDataSource(db, project.resources, invocation, original.source, retained)
      ).rejects.toThrow('capability_permission_denied');
    }
  } finally {
    permit = true;
  }
  await publications.call(invocation, 'data.read.close', { readId: read.readId });
  await expect(
    validateRecordedDataSource(db, project.resources, invocation, original.source, {
      readId: read.readId
    })
  ).rejects.toThrow('data_read_context_unavailable');
});

it('refuses path traversal, symlinks, missing files and a replaced folder binding', async () => {
  await writeFile(join(root, 'outside.txt'), 'private');
  await symlink(join(root, 'outside.txt'), join(folder, 'link.txt'));
  const data = readSource();
  await expect(data.read('../outside.txt')).rejects.toThrow();
  await expect(data.read('link.txt')).rejects.toThrow();
  await expect(data.read('missing.pptx')).rejects.toThrow();
  const result = await data.read('交流材料/首开.pptx');
  await runtime.runtime.context.sqliteDatabase.query(
    'UPDATE projects SET local_path=NULL WHERE id=?',
    [projectId]
  );
  await expect(data.fromSource(result.source)).rejects.toThrow();
});

it('rejects cached extraction lookup and completion when the Office host closes', async () => {
  const office = runtime.runtime.context.office;
  let closing: Promise<void> | undefined;
  await expect(
    office.withCachedFileText(async (lookup) => {
      closing = office.close();
      expect(() => lookup('closed.pptx', new Uint8Array())).toThrow('office_unavailable');
    })
  ).rejects.toThrow('office_unavailable');
  await closing;
  await expect(office.withCachedFileText(async () => {})).rejects.toThrow(
    'Office Cordis 插件已关闭。'
  );
});

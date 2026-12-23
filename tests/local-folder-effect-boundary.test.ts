import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { createProjectFileToolsAccess } from '@keeco/execution-plane';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { projectSourceLimits } from '@keeco/contracts';
import {
  ProjectEffectUnconfirmedError,
  ProjectError,
  ProjectFilePreconditionError
} from '@keeco/session/portable';
import { LocalCodeFiles } from '@keeco/plugins/project-files';
import { projectFileNativeTools } from '@keeco/plugins/workspace-files';
import { SqliteDatabase } from '@keeco/storage';
import { LocalFolderRunLedger } from '../apps/api/src/local-folder-write-recovery.js';
import { registerProjectRoutes } from '../apps/api/src/projects.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The real local store over a temporary directory; only the revision database is replaced. */
async function localStore() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-local-effect-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const revisions = new Map<string, Record<string, unknown>>();
  const state = { failing: false };
  const db = {
    coordinate: (_key: string, work: () => Promise<unknown>) => work(),
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('SELECT * FROM local_code_files')) {
        const prior = revisions.get(`${params[0]}\u0000${params[1]}`);
        return { rows: prior ? [prior] : [] };
      }
      if (sql.startsWith('SELECT id FROM local_code_files')) return { rows: [{ id: 'revision' }] };
      if (sql.startsWith('INSERT INTO local_code_files')) {
        if (state.failing) throw new Error('database is locked');
        const [id, projectId, path, digest, version, lifecycle, updatedAt] = params as string[];
        revisions.set(`${projectId}\u0000${path}`, {
          id,
          project_id: projectId,
          path,
          digest,
          version,
          lifecycle,
          updated_at: updatedAt
        });
      }
      return { rows: [] };
    }
  };
  const folders = {
    withFolderPermission: (
      _actor: unknown,
      id: string,
      _permission: string,
      work: () => unknown
    ) => {
      expect(id).toBe('project');
      return work();
    },
    access: async () => ({ path: root, revision: 1, validate: async () => {} }),
    ignoredPaths: async () => new Set(['private'])
  };
  const files = new LocalCodeFiles(db as never, folders as never);
  const actor = { tenantId: 'tenant', userId: 'owner' } as never;
  const projectId = 'project';
  const put = async (path: string, content: string | Buffer) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), content);
  };
  return { root, files, actor, projectId, state, put };
}

it('follows local image edits only in the bound session and preserves explicit revision checks', async () => {
  const h = await localStore();
  const sessionId = newEntityId();
  const projectId = newEntityId();
  const path = 'images/photo (1).png';
  const bytes = Buffer.alloc(1024 * 1024 + 1);
  bytes.write(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  await h.put(path, bytes);
  const projectFiles = createProjectFileToolsAccess({
    files: h.files,
    target: async () => ({ projectId, lifecycle: 'active' })
  });
  const tool = projectFileNativeTools(() => ({ projectFiles })).find(
    (tool) => tool.id === 'workspace.files.read'
  )!;
  const input = {
    principal: { tenantId: 'tenant', subject: { kind: 'user', id: 'owner' } },
    sessionContext: { sessionId }
  };
  const result = await tool.run({ path }, { input } as never, undefined, { callId: 'view' });
  const digest = createHash('sha256').update(bytes).digest('hex');
  const url = `/api/v1/projects/${projectId}/files/content?path=images%2Fphoto%20%281%29.png&expectedVersion=1&expectedDigest=${digest}&sessionId=${sessionId}`;
  expect(result).toMatchObject({ formatClass: 'binary', mediaType: 'image/png', previewUrl: url });

  const app = Fastify();
  cleanups.push(() => app.close());
  app.decorateRequest('localActor', null);
  app.addHook('preHandler', async (request) => {
    request.localActor = { tenantId: 'tenant', userId: 'owner', ownerId: 'owner' };
  });
  let bound = true;
  registerProjectRoutes(app, {
    projects: { sessionProjects: async () => ({}) } as never,
    files: h.files,
    localFolders: {
      sessionFolder: async (_actor: unknown, id: string) =>
        bound && id === sessionId ? { id: projectId } : null
    } as never
  });
  const preview = await app.inject(url);
  expect(preview.statusCode).toBe(200);
  expect(preview.rawPayload.equals(bytes)).toBe(true);
  bound = false;
  expect((await app.inject(url)).statusCode).toBe(403);
  expect((await app.inject(url.split('&sessionId=')[0]!)).statusCode).toBe(200);
  bound = true;
  const edited = Buffer.from(bytes);
  edited[edited.length - 1] = 1;
  await h.put(path, edited);
  expect((await app.inject(url)).rawPayload.equals(edited)).toBe(true);
  expect((await app.inject(url.split('&sessionId=')[0]!)).statusCode).toBe(409);
  await h.put(path, 'changed');
  expect((await app.inject(url)).statusCode).toBe(409);
  await h.put(path, 'x'.repeat(bytes.length));
  await expect(h.files.read(h.actor, projectId, path)).rejects.toMatchObject({
    code: 'project_file_too_large'
  });
});

it('reads PDF and Office originals above the text limit and protects ASCII PDFs from text edits', async () => {
  const h = await localStore();
  for (const [path, header] of [
    ['book.pdf', '%PDF-1.7'],
    ['slides.pptx', 'PK\x03\x04']
  ] as const) {
    const bytes = Buffer.alloc(1024 * 1024 + 1);
    bytes.write(header);
    await h.put(path, bytes);
    const page = await h.files.read(h.actor, h.projectId, path);
    expect(page.formatClass).toBe('binary');
    const original = await h.files.readBytes(h.actor, h.projectId, path, page.file.version);
    expect(original.bytes.equals(bytes)).toBe(true);
  }
  const path = 'small.pdf';
  const content = '%PDF-1.7\n%%EOF';
  await h.put(path, content);
  const page = await h.files.read(h.actor, h.projectId, path);
  expect(page.formatClass).toBe('binary');
  await expect(
    h.files.write(h.actor, h.projectId, {
      path,
      expectedVersion: page.file.version,
      content: 'text'
    })
  ).rejects.toMatchObject({ code: 'project_file_invalid_path' });
  expect(await readFile(join(h.root, path), 'utf8')).toBe(content);
});

it('preserves the sandbox tree order and empty directories without reading unrelated archives', async () => {
  const h = await localStore();
  const snapshot = (paths?: string[]) => h.files.snapshot(h.actor, h.projectId, paths);
  await h.put('packages/api/src/index.ts', 'import { x } from "../../shared/x.js"');
  await h.put('packages/shared/x.ts', 'export const x = 1');
  await h.put('tsconfig.json', '{}');
  await mkdir(join(h.root, 'packages/api/cache'));
  const full = await snapshot();
  await h.put('packages/shared/y.ts', 'unrelated');
  await h.put('archive', '');
  await truncate(join(h.root, 'archive'), projectSourceLimits.fileBytes + 1);
  await expect(snapshot()).rejects.toMatchObject({ code: 'project_file_too_large' });
  expect(
    await h.files.sourceDigests(h.actor, h.projectId, (path) => path !== 'archive')
  ).toHaveProperty(['packages/shared/y.ts']);
  const paths = ['tsconfig.json', 'packages/shared/x.ts', 'packages/api'];
  expect(await snapshot([...paths, 'packages/api', 'packages/api/src'])).toEqual(full);
  expect(await h.files.sourceInputs(h.actor, h.projectId, ['packages/api', 'missing'])).toEqual([]);
  await h.put('packages/api/src/new.ts', 'added');
  expect((await snapshot(paths)).digest).not.toBe(full.digest);
});

it('refuses missing, ignored or linked inputs even alongside a selected parent', async () => {
  const h = await localStore();
  await mkdir(join(h.root, '.git'));
  await h.put('private/ignored.js', 'ignored');
  await h.put('src/.env', 'hidden');
  await h.put('src/open.js', 'open');
  await symlink('open.js', join(h.root, 'src/link.js'));
  const snapshot = (paths: string[]) => h.files.snapshot(h.actor, h.projectId, paths);
  expect((await snapshot(['src'])).files.map((f) => f.path)).toEqual(['src/open.js']);
  await expect(snapshot(['src', 'src/missing.js'])).rejects.toMatchObject({
    code: 'project_file_not_found',
    message: expect.stringContaining('src/missing.js')
  });
  for (const paths of [
    [],
    ['../src'],
    ['src/*'],
    ['private/ignored.js'],
    ['src', 'src/.env'],
    ['src', 'src/link.js']
  ])
    await expect(snapshot(paths)).rejects.toMatchObject({ code: 'project_file_invalid_path' });
});

it('resolves a versioned TSX call across configs and re-exports without returning source', async () => {
  const h = await localStore();
  const path = 'plugins/ui/page.tsx';
  const line = 'const field = ["😀", display(10)];';
  await h.put(path, "import {format as display} from '@shared';\n" + line);
  await h.put('plugins/tsconfig.json', '{"include":["**/*.ts"]}');
  await h.put('tsconfig.base.json', '{"compilerOptions":{"strict":true}}');
  const config = JSON.stringify({
    extends: '../tsconfig.base.json',
    include: ['../plugins/**/page.tsx'],
    compilerOptions: { paths: { '@shared': ['./index.ts'] } }
  });
  await h.put('client/tsconfig.json', config);
  await h.put('client/index.ts', "export * from './format.js'");
  await h.put('client/format.ts', 'export function format(n: number) { return "source only"; }');
  const query = { path, expectedVersion: 1, line: 2, column: line.indexOf('display') + 1 };
  const lookup = () => h.files.definition(h.actor, h.projectId, query);
  const result = await lookup();
  expect(result).toMatchObject({
    status: 'resolved',
    name: 'display',
    locations: [
      { path: 'client/format.ts', line: 1, column: 17, kind: 'FunctionDeclaration', version: 1 }
    ],
    via: [
      { path, line: 1 },
      { path: 'client/index.ts', line: 1 }
    ]
  });
  expect(JSON.stringify(result)).not.toContain('source only');
  await h.put('other/tsconfig.json', config);
  await h.put('other/index.ts', 'export function format() {}');
  expect(await lookup()).toMatchObject({
    status: 'ambiguous',
    locations: [{ path: 'client/format.ts' }, { path: 'other/index.ts' }]
  });
  await h.put('other/tsconfig.json', '{}');
  await h.put('client/tsconfig.json', '{}');
  expect(await lookup()).toMatchObject({ status: 'alias', locations: [{ path, line: 1 }] });
  await h.put(path, 'const changed = true;');
  await expect(lookup()).rejects.toMatchObject({ code: 'project_file_version_conflict' });
});

it('discards a result if a dependency changes before disclosure', async () => {
  const h = await localStore();
  await h.put('.git/HEAD', '');
  await h.put('app.js', "import {run} from './lib.js';\nrun()");
  await h.put('lib.js', 'export function run() {}');
  let checks = 0;
  h.files.folders.ignoredPaths = async () => {
    if (++checks === 2) await h.put('lib.js', 'export function other() {}');
    return new Set<string>();
  };
  await expect(
    h.files.definition(h.actor, h.projectId, {
      path: 'app.js',
      expectedVersion: 1,
      line: 2,
      column: 1
    })
  ).rejects.toMatchObject({ code: 'project_file_version_conflict' });
});

it('reports competing exports, declaration-only targets and ignored imports separately', async () => {
  const h = await localStore();
  const path = 'app.ts';
  await h.put(path, "import { run } from './index';\nrun()");
  const lookup = () =>
    h.files.definition(h.actor, h.projectId, { path, expectedVersion: 1, line: 2, column: 1 });
  await h.put('index.ts', "export * from './one'; export * from './two'");
  await h.put('one.ts', 'export function run() {}');
  await h.put('two.ts', 'export function run() {}');
  expect(await lookup()).toMatchObject({
    status: 'ambiguous',
    locations: [{ path: 'one.ts' }, { path: 'two.ts' }]
  });
  await h.put('index.ts', "export {run} from './types'");
  await h.put('types.d.ts', 'export function run(): void;');
  expect(await lookup()).toMatchObject({
    status: 'declaration',
    locations: [{ path: 'types.d.ts' }]
  });
  await h.put('.git/HEAD', '');
  await h.put('index.ts', "export {run} from './private/run'");
  await h.put('private/run.ts', 'export function run() {}');
  const result = await lookup();
  expect(result.status).toBe('alias');
  expect(JSON.stringify(result)).not.toContain('private');
});

it('rejects overlapping anchors and edits only the unique text in the saved version', async () => {
  const h = await localStore();
  const path = 'src/label.ts';
  const before = '\uFEFFconst name = "aaa";\r\n// 用户未提交的内容😀\r\n';
  await h.put(path, before);
  const read = await h.files.read(h.actor, h.projectId, path, 0, undefined, { start: 1, count: 1 });
  const input = {
    path,
    expectedVersion: read.file.version,
    oldString: 'aa',
    newString: '$&',
    replaceAll: false
  };
  await expect(h.files.edit(h.actor, h.projectId, input)).rejects.toMatchObject({
    code: 'project_file_edit_ambiguous'
  });
  for (const newString of ['a\0b', '\uD800']) {
    await expect(
      h.files.edit(h.actor, h.projectId, { ...input, oldString: 'aaa', newString })
    ).rejects.toBeInstanceOf(ProjectFilePreconditionError);
  }
  expect(await readFile(join(h.root, path))).toEqual(Buffer.from(before));
  const edited = await h.files.edit(h.actor, h.projectId, { ...input, oldString: 'aaa' });
  expect(edited.replacements).toBe(1);
  expect(edited.file.version).toBe(read.file.version + 1);
  expect(await readFile(join(h.root, path))).toEqual(
    Buffer.from(before.replace('aaa', () => '$&'))
  );
});

it('a local mutation refused before it changes anything stays a known refusal', async () => {
  const h = await localStore();
  await h.put('dir/a.txt', 'one');
  await h.put('dir/b.txt', 'two');
  const { revision } = await h.files.observeNode(h.actor, h.projectId, 'dir');
  await h.put('dir/b.txt', 'changed after the observation');
  const refusal = await h.files
    .removeNode(h.actor, h.projectId, { path: 'dir', expectedRevision: revision })
    .catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(ProjectError);
  expect(refusal).not.toBeInstanceOf(ProjectEffectUnconfirmedError);
  expect((refusal as ProjectError).code).toBe('project_file_version_conflict');
  expect((await readdir(join(h.root, 'dir'))).sort()).toEqual(['a.txt', 'b.txt']);
  const current = await h.files.observeNode(h.actor, h.projectId, 'dir');
  expect(
    await h.files.removeNode(h.actor, h.projectId, {
      path: 'dir',
      expectedRevision: current.revision
    })
  ).toEqual({ path: 'dir', kind: 'directory', files: ['dir/a.txt', 'dir/b.txt'] });
});

it('a local mutation that fails after changing the filesystem reports an unconfirmed effect', async () => {
  const h = await localStore();
  await h.put('dir/a.txt', 'one');
  await h.put('dir/b.txt', 'two');
  const { revision } = await h.files.observeNode(h.actor, h.projectId, 'dir');
  h.state.failing = true;
  const failure = await h.files
    .removeNode(h.actor, h.projectId, { path: 'dir', expectedRevision: revision })
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProjectEffectUnconfirmedError);
  expect((failure as ProjectEffectUnconfirmedError).cause).toMatchObject({
    message: 'database is locked'
  });
  // The report matches the disk: one file is gone, the rest was kept.
  expect((await readdir(join(h.root, 'dir'))).sort()).toHaveLength(1);
  expect(existsSync(join(h.root, 'dir'))).toBe(true);
});

it('a file replaced on disk whose revision could not be recorded reports an unconfirmed effect', async () => {
  const h = await localStore();
  await h.put('a.txt', 'one');
  const { file } = await h.files.read(h.actor, h.projectId, 'a.txt');
  h.state.failing = true;
  const failure = await h.files
    .write(h.actor, h.projectId, { path: 'a.txt', content: 'two', expectedVersion: file.version })
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProjectEffectUnconfirmedError);
  expect(await readFile(join(h.root, 'a.txt'), 'utf8')).toBe('two');
});

it('a stale version check before a single file is staged stays a precondition refusal', async () => {
  const h = await localStore();
  await h.put('a.txt', 'one');
  const { file } = await h.files.read(h.actor, h.projectId, 'a.txt');
  const refusal = await h.files
    .write(h.actor, h.projectId, {
      path: 'a.txt',
      content: 'two',
      expectedVersion: file.version + 1
    })
    .catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(ProjectFilePreconditionError);
  expect(refusal).not.toBeInstanceOf(ProjectEffectUnconfirmedError);
  expect(await readFile(join(h.root, 'a.txt'), 'utf8')).toBe('one');
});

it.each([
  {
    label: 'an unconfirmed effect is declared unknown to the ledger',
    fail: () => new ProjectEffectUnconfirmedError('project_file_version_conflict', 'unconfirmed'),
    code: 'EXTERNAL_UNKNOWN'
  },
  {
    label: 'a refusal before any change is a known failure',
    fail: () => new ProjectError('project_file_version_conflict', 'file changed, read again'),
    code: undefined
  },
  {
    label: 'a failed precondition is a known refusal',
    fail: () => new ProjectFilePreconditionError(),
    code: 'DISPATCH_REFUSED'
  }
])('the project file tool boundary maps $label', async ({ fail, code }) => {
  const access = createProjectFileToolsAccess({
    files: {
      write: async () => {
        throw fail();
      }
    } as never,
    target: async () => ({ projectId: 'project', lifecycle: 'active' }) as never
  });
  const error = await access
    .write({
      actor: { tenantId: 'tenant', userId: 'owner' } as never,
      sessionId: 'session',
      path: 'a.txt',
      content: 'two',
      expectedVersion: 1
    } as never)
    .catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect((error as { code?: string }).code).toBe(code);
  expect((error as Error).message).toMatch(/^project_file_version_conflict: /);
});

async function journaledMutation(operation: 'write' | 'edit') {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-write-ledger-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(directory, 'authority.db'));
  cleanups.push(() => db.close());
  const store = await SqliteRunStore.open(db);
  await db.transaction([
    {
      sql: `CREATE TABLE runtime_sessions (
        id TEXT PRIMARY KEY, header TEXT NOT NULL, inherited INTEGER NOT NULL CHECK(inherited>=0),
        event_count INTEGER NOT NULL DEFAULT 0 CHECK(event_count>=0),
        materialized INTEGER NOT NULL DEFAULT 0, writer TEXT,
        checkpoint_seq INTEGER, checkpoint_data BLOB, checkpoint_digest TEXT)`,
      script: false
    },
    {
      sql: `CREATE TABLE runtime_session_events (
        session_id TEXT NOT NULL REFERENCES runtime_sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL CHECK(seq>=0), event TEXT NOT NULL,
        PRIMARY KEY(session_id,seq))`,
      script: false
    },
    {
      sql: 'CREATE TABLE session_aliases (session_id TEXT NOT NULL, source_kind TEXT NOT NULL)',
      script: false
    },
    {
      sql: `CREATE TABLE local_folder_write_evidence (
        run_id TEXT NOT NULL, call_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
        runtime_session_id TEXT NOT NULL, binding_digest TEXT NOT NULL,
        original_fence TEXT NOT NULL, active_fence TEXT NOT NULL, original_generation INTEGER NOT NULL,
        evidence TEXT NOT NULL, reviewed_inputs TEXT, file_result TEXT, PRIMARY KEY(run_id,call_id),
        FOREIGN KEY(run_id,call_id) REFERENCES agent_call_correlations(run_id,call_id) ON DELETE CASCADE)`,
      script: false
    }
  ]);
  const ledger = new LocalFolderRunLedger(db, store);
  const runId = newEntityId(),
    tenantId = newEntityId(),
    runtimeSessionId = newEntityId();
  await store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId,
    workspaceId: newEntityId(),
    authority: 'local',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: 'isolated write',
    tools: [],
    budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 60000 },
    binding: null,
    principal: null,
    history: null,
    now: new Date()
  });
  expect(
    (
      await ledger.claimQueuedRun({
        tenantId,
        conversationId: newEntityId(),
        runId,
        runtimeSessionId,
        publicationId: newEntityId(),
        generationId: newEntityId(),
        createdAt: new Date().toISOString()
      })
    ).claimed
  ).toBe(true);
  const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
  const capability = 'workspace.files.' + operation;
  const record = {
    runId,
    callId: 'tool:' + operation,
    attemptId: 'tool:' + operation,
    providerOrTool: capability,
    kind: 'tool' as const,
    intent: {
      arguments:
        operation === 'edit'
          ? { path: 'a.txt', expectedVersion: 1, oldString: 'one', newString: 'two' }
          : { path: 'a.txt', expectedVersion: 1, content: 'two' },
      schemaDigest: `sha256:${'b'.repeat(64)}`,
      sideEffect: 'external-unknown' as const,
      executionPin: { capability }
    },
    writerFence: ownership.writerFence
  };
  expect((await ledger.beginDispatch({ ...record, ownership })).state).toBe('new');
  // The write began in an earlier attempt: its evidence record exists.
  await db.query(
    `INSERT INTO local_folder_write_evidence
    (run_id,call_id,attempt_id,runtime_session_id,binding_digest,original_fence,active_fence,original_generation,evidence)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    [
      runId,
      record.callId,
      record.attemptId,
      runtimeSessionId,
      'binding',
      ownership.writerFence,
      ownership.writerFence,
      1,
      JSON.stringify({
        ...(operation === 'edit'
          ? { edit: { beforeDigest: 'a'.repeat(64), replacements: 1 } }
          : {}),
        scope: 'fixture',
        prepared: false,
        mode: 0o600,
        parent: 'absent',
        directory: join(directory, 'absent'),
        before: null,
        stage: `.keeco-write-${'a'.repeat(32)}`,
        staged: {
          identity: 'absent',
          revision: '',
          modified: '0',
          links: 1,
          directory: false,
          file: true
        }
      })
    ]
  );
  return { db, ledger, record, runId };
}

it.each(['write', 'edit'] as const)(
  'keeps an unconfirmed local %s refusal as an unknown effect',
  async (operation) => {
    const { ledger, record, runId } = await journaledMutation(operation);
    await ledger.recordReceipt(record, {
      outcome: 'failed',
      toolResultVersion: 'native-tool-result-v1',
      result: {
        isError: true,
        error: { message: 'project_archived', info: { code: 'DISPATCH_REFUSED' } },
        content: []
      },
      reason: 'project_archived'
    });
    expect((await ledger.loadCorrelations(runId, [record.callId]))[0]).toMatchObject({
      dispatchState: 'external-unknown',
      receipt: { outcome: 'external-unknown' }
    });
  }
);

it('settles an edit only for its original declaration, saved file and actual replacement count', async () => {
  const { db, ledger, record, runId } = await journaledMutation('edit');
  const file = { path: 'a.txt', version: 2, digest: 'b'.repeat(64) };
  await db.query(
    'UPDATE local_folder_write_evidence SET file_result=? WHERE run_id=? AND call_id=?',
    [JSON.stringify(file), runId, record.callId]
  );
  const success = (replacements: number, saved = file) => ({
    outcome: 'succeeded' as const,
    toolResultVersion: 'native-tool-result-v1' as const,
    result: { isError: false, value: { file: saved, replacements }, content: [] }
  });
  await expect(
    ledger.recordReceipt({ ...record, providerOrTool: 'workspace.files.write' }, success(1))
  ).rejects.toThrow('dispatch_identity_conflict');
  await expect(
    ledger.recordReceipt(
      {
        ...record,
        intent: { ...record.intent, arguments: { ...record.intent.arguments, replaceAll: false } }
      },
      success(1)
    )
  ).rejects.toThrow('dispatch_identity_conflict');
  await expect(ledger.recordReceipt(record, success(2))).rejects.toThrow(
    'project_write_outcome_unconfirmed'
  );
  await expect(ledger.recordReceipt(record, success(1, { ...file, version: 3 }))).rejects.toThrow(
    'project_write_outcome_unconfirmed'
  );
  await ledger.recordReceipt(record, success(1));
  expect((await ledger.loadCorrelations(runId, [record.callId]))[0]?.receipt).toEqual(success(1));
});

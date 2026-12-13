// Temporary personal-project browser acceptance. All writes are isolated.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { SqlIdentityStore, hashPassword } from '@keeco/identity';
const managed = process.argv.includes('--managed');
const managedTenantId = newEntityId();
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { pgProjects, pgSessionStore, pgProjectFiles } from '@keeco/session';
import { SqlFileCatalog } from '@keeco/files';
import { SqlDocumentStore } from '@keeco/document';
import { buildApp } from '../../apps/api/dist/app.js';
import { ProjectWorkspaceManager, projectWorkspaceDirectory } from '@keeco/execution-plane';
import { cleanupProjectSandboxes } from '../../packages/execution-plane/dist/project-sandbox.js';
import { verifyProjectGit } from './project-git-workbench.mjs';
import { verifyOfficeWorkbench } from './office-workbench.mjs';
const git = process.argv.includes('--git');
const verifyOnly = process.argv.includes('--verify-git');
const office = process.argv.includes('--office');
const verifyOfficeOnly = process.argv.includes('--verify-office');
const workbench = git || office || process.argv.includes('--workbench');
if (verifyOfficeOnly && !office) throw Error('--verify-office requires --office');
if (verifyOnly && !git) throw Error('--verify-git requires --git');
if (git && managed) throw Error('--git requires the personal project fixture');
const port = 4321;
const schema = 'projects_browser_' + randomBytes(8).toString('hex');
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-projects-browser-'));
let pool, app, closing, repositoryDirectory;
async function close() {
  if (closing) return closing;
  closing = (async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (repositoryDirectory) {
          const tree = await realpath(repositoryDirectory).catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (tree) await cleanupProjectSandboxes(tree);
        }
      } finally {
        try {
          if (pool) await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
        } finally {
          await pool?.end();
          rmSync(directory, { recursive: true, force: true });
        }
      }
    }
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw Error('Dedicated test database required');
  const daily = existsSync('config/local.yaml') ? await loadConfig('config/local.yaml') : null;
  const endpoint = (connection) => {
    const url = new URL(connection);
    return `${['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? 'loopback' : url.hostname}:${url.port || 5432}${url.pathname}`;
  };
  if (
    daily?.database &&
    endpoint(loaded.database.connectionString) === endpoint(daily.database.connectionString)
  )
    throw Error('TEST database must differ from daily database');
  const database = { ...loaded.database, schema };
  pool = createPool(database, () => {});
  await migrate(pool, resolve('migrations'), schema);
  const config = configSchema.parse({
    database,
    ...(managed ? { runtime: { tenantId: managedTenantId } } : {}),
    server: { host: '127.0.0.1', port },
    artifacts: { directory: resolve(directory, 'attachments') },
    ...(git
      ? {
          projects: {
            workspacesDirectory: resolve(directory, 'repositories'),
            sandboxImage: process.env.KEECO_PROJECT_SANDBOX_IMAGE || 'keeco-project-runtime:local'
          }
        }
      : {}),
    identity: { cookieName: 'keeco_' + schema },
    dev: { ui: { upstream: process.env.KEECO_ACCEPTANCE_UI_UPSTREAM || 'http://127.0.0.1:5173' } },
    secrets: { masterKey: randomBytes(32).toString('base64') },
    logging: { level: 'silent' }
  });
  app = (await buildApp(config)).app;
  const email = 'project-browser@example.test',
    password = 'Project-browser-isolated-123';
  if (managed) {
    await new SqlIdentityStore(postgresEngine(pool, { detached: true })).createUser({
      id: newEntityId(),
      tenantId: managedTenantId,
      email,
      displayName: '旧组织项目验收',
      roles: ['member'],
      passwordHash: await hashPassword(password)
    });
  } else {
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password, displayName: '个人项目验收' }
    });
    if (registered.statusCode !== 201) throw Error('Registration failed');
  }
  const {
    rows: [user]
  } = await pool.query('SELECT id,tenant_id FROM identity_users WHERE email=$1', [email]);
  const actor = { tenantId: user.tenant_id, userId: user.id };
  const projects = pgProjects(pool);
  const project = managed
    ? null
    : await projects.create(actor, {
        name: '个人产品发布',
        description: '整理调研、发布方案与演示页面。',
        commandKey: 'seed-project'
      });
  const store = pgSessionStore(pool);
  const sessionId = newEntityId();
  await store.createSession({
    sessionId,
    tenantId: actor.tenantId,
    workspaceId: config.runtime.workspaceId,
    ownerType: 'human',
    ownerId: actor.userId,
    title: '发布方案讨论',
    now: new Date()
  });
  if (project) await projects.assign(actor, sessionId, project.id, 0);
  if (project && workbench) {
    const files = pgProjectFiles(pool);
    await files.write(actor, project.id, {
      path: 'src/main.ts',
      content: 'export const greeting = "Hello KeeCo";\n',
      expectedVersion: 0
    });
    await files.write(actor, project.id, {
      path: 'README.md',
      content: '# 项目工作区\n\n文件与对话共同协作。\n',
      expectedVersion: 0
    });
    await files.write(actor, project.id, {
      path: 'index.html',
      content:
        '<!doctype html><html><body><h1>Workspace page</h1><button onclick="this.textContent=\'Rendered\'">Run</button></body></html>',
      expectedVersion: 0
    });
    const catalog = new SqlFileCatalog(
      postgresEngine(pool),
      new SqlDocumentStore(postgresEngine(pool)),
      {
        attachmentIds: 'publication',
        directoryIndex: false
      }
    );
    for (const name of ['notes.md', 'second.md'])
      await catalog.operate(actor, { action: 'create-file', parentId: null, name });
  }
  if (git && project) {
    const manager = ProjectWorkspaceManager.forPostgres(pool, {
      directory: config.projects.workspacesDirectory,
      sandboxImage: config.projects.sandboxImage
    });
    // Record before bootstrap, so failures also reclaim any containers/repository.
    repositoryDirectory = projectWorkspaceDirectory(
      config.projects.workspacesDirectory,
      actor.tenantId,
      project.id
    );
    await verifyProjectGit({
      app,
      manager,
      actor,
      projectId: project.id,
      email,
      password,
      browser: !verifyOnly
    });
    if (verifyOnly) {
      await close();
      console.log(JSON.stringify({ result: 'passed', cleaned: true, schema }));
      process.exit(0);
    }
  }
  if (office) {
    await verifyOfficeWorkbench({
      app,
      pool,
      actor,
      directory: config.artifacts.directory,
      email,
      password
    });
    if (verifyOfficeOnly) {
      await close();
      console.log(JSON.stringify({ result: 'passed', cleaned: true, schema }));
      process.exit(0);
    }
  }
  await app.listen({ host: '127.0.0.1', port });
  console.log(
    JSON.stringify({
      url:
        'http://127.0.0.1:' +
        port +
        (project && !workbench ? '/session?project=' + project.id : '/session/' + sessionId),
      email,
      password,
      schema,
      projectId: project?.id,
      directory,
      repositoryDirectory
    })
  );
} catch (error) {
  await close();
  throw error;
}

import { boundedTestDatabase, migrateTestSchema } from '../helpers/bounded-test-database.js';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { chromium } from 'playwright';
import { loadConfig, configSchema } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  createProjectFileToolsAccess,
  pgProjectFileToolStorage,
  projectWorkspaceDirectory,
  ProjectWorkspaceManager
} from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { InMemoryInteractionStore, InteractionAuthority } from '@keeco/interaction-runtime';
import type { Observation } from '@keeco/interaction-contracts';
import { PlaywrightProvider } from '@keeco/browser-use-playwright';
import { BrowserUseService, type RunContext } from '@keeco/browser-use';
import { buildApp } from '../../apps/api/src/app.js';
import { mkDockerMountableDir } from '../helpers/docker-mountable.js';
import {
  FAKE_AUTHORITY_ACCOUNT,
  FakeAuthoritySource,
  mkLaunchRoot,
  rmLaunchRoot,
  siteDevService
} from './helpers/browser-site.js';

/**
 * WP09 step 5 / A22 — the development loop as one chain of REAL pieces:
 * a pinned bug page served from the project's own materialized workspace →
 * browser verification under fixed conditions (same URL, same predicate,
 * fresh observation) → the code fix through the session-domain project code
 * tools (workspace.files.edit per-path CAS) → the workspace's git diff as the
 * change evidence → a same-conditions retest that now passes.
 *
 * "相同条件验证，差异与证据关联" is locked structurally: every check uses the
 * one CONDITION descriptor, and the diff is attributable to the fix alone
 * (clean baseline → exactly one dirty file, the edited one).
 *
 * PG-gated (one-shot schema + full migrations) like the other project
 * workspace suites; Chromium-gated like the other browser suites.
 */

const describePg =
  existsSync('.local/test-database.yaml') && existsSync(chromium.executablePath())
    ? describe
    : describe.skip;

/** The one condition every check in the loop applies — never rephrased. */
const CONDITION = 'button "送信する" is present';

const BUGGED_PAGE = `<!doctype html>
<html lang="ja">
<head><meta charset="utf-8"><title>注文フォーム</title></head>
<body>
<main>
  <h1>注文フォーム</h1>
  <label for="item">品名</label>
  <input id="item" aria-label="品名" type="text">
  <button type="button" id="send">送信</button>
</main>
</body>
</html>
`;

/** The fix: the submit button label is the only change. */
const FIX_OLD = '<button type="button" id="send">送信</button>';
const FIX_NEW = '<button type="button" id="send">送信する</button>';

interface DevLoopEvidence {
  readonly url: string;
  readonly condition: string;
  readonly before: { observationId: string; revision: number; pass: boolean };
  readonly controlRetest: { pass: boolean };
  readonly fix: { path: string; via: string; replacements: number; version: number };
  readonly after: { observationId: string; revision: number; pass: boolean };
  readonly diff: { path: string; removed: string[]; added: string[] };
}

function findButton(observation: Observation, name: string): boolean {
  for (const part of observation.parts) {
    if (part.mode !== 'dom') continue;
    for (const node of part.nodes) {
      if (node.role === 'button' && node.name === name) return true;
    }
  }
  return false;
}

/** Content lines a git diff marks removed/added (file headers excluded). */
function changedLines(diffText: string, marker: '-' | '+'): string[] {
  return diffText
    .split('\n')
    .filter((line) => line.startsWith(marker) && !line.startsWith(marker.repeat(2)))
    .map((line) => line.slice(1));
}

describePg('A22 development loop: bug page → project code fix → same-condition retest', () => {
  it('chains browser verification, workspace.files.edit and the workspace git diff into one evidence record', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Dedicated test database required');
    const schema = 'devloop_' + randomBytes(8).toString('hex');
    const artifactsDirectory = mkdtempSync(resolve(tmpdir(), 'keeco-devloop-artifacts-'));
    // Bind-mounted into the project sandbox container (git baseline + diff),
    // so it must be docker-mountable on this machine — see the helper.
    const workspaceRoot = mkDockerMountableDir('devloop-tree');
    const database = boundedTestDatabase(config.database, schema);
    const pool = createPool(database, () => {});
    let api: Awaited<ReturnType<typeof buildApp>> | undefined;
    let launchRoot = '';
    let staticServer: ReturnType<typeof createServer> | undefined;
    let provider: PlaywrightProvider | undefined;
    try {
      await migrateTestSchema(pool, schema);
      api = await buildApp(
        configSchema.parse({
          database,
          artifacts: { directory: artifactsDirectory },
          projects: { workspacesDirectory: workspaceRoot },
          identity: { cookieName: 'keeco_' + schema },
          secrets: { masterKey: randomBytes(32).toString('base64') },
          logging: { level: 'silent' }
        })
      );
      const app = api.app;
      const registered = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: 'devloop-owner@example.test', password: 'Devloop-password-123' }
      });
      expect(registered.statusCode, registered.body).toBe(201);
      const cookies = registered.headers['set-cookie'];
      const cookie = (Array.isArray(cookies) ? cookies[0] : cookies)!.split(';')[0]!;
      const {
        rows: [user]
      } = await pool.query<{ id: string; tenant_id: string }>(
        'SELECT id,tenant_id FROM identity_users WHERE email=$1',
        ['devloop-owner@example.test']
      );
      const actor = { tenantId: user!.tenant_id, userId: user!.id };
      const headers = { cookie };

      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers,
        payload: { name: '開発ループ', description: 'A22', commandKey: 'create' }
      });
      expect(created.statusCode, created.body).toBe(200);
      const projectId = created.json().project.id as string;

      // Session → owned project link (the resolution every session-domain
      // tool call performs per call).
      const draft = await app.inject({ method: 'POST', url: '/api/v1/session-drafts', headers });
      expect(draft.statusCode).toBe(201);
      const started = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        headers,
        payload: {
          submissionToken: draft.json().submissionToken,
          projectId,
          text: '送信ボタンのラベルを直す',
          kind: 'context'
        }
      });
      expect(started.statusCode, started.body).toBe(200);
      const sessionId = started.json().sessionId as string;

      // The pinned bug page enters the database-authoritative tree (v1).
      const written = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/${projectId}/files/write`,
        headers,
        payload: { path: 'site/index.html', content: BUGGED_PAGE, expectedVersion: 0 }
      });
      expect(written.statusCode, written.body).toBe(200);
      expect(written.json().file.version).toBe(1);

      // First workspace span: materialize + git baseline. The baseline is
      // clean, so any later diff is attributable to the fix alone.
      const manager = ProjectWorkspaceManager.forPostgres(pool, { directory: workspaceRoot });
      const tree = projectWorkspaceDirectory(workspaceRoot, actor.tenantId, projectId);
      const baseline = await manager.gitStatus(actor, projectId);
      expect(baseline.exitCode).toBe(0);
      expect(baseline.dirtyFiles).toBe(0);

      // The site server reads from the materialized tree per request: a
      // re-materialized fix is served without any server-side restart.
      staticServer = createServer((request, response) => {
        if ((request.url ?? '/') !== '/') {
          response.writeHead(404);
          response.end('not found');
          return;
        }
        readFile(join(tree, 'site', 'index.html'))
          .then((bytes) => {
            response.writeHead(200, {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store'
            });
            response.end(bytes);
          })
          .catch(() => {
            response.writeHead(404);
            response.end('not found');
          });
      });
      await new Promise<void>((listen) => staticServer!.listen(0, '127.0.0.1', listen));
      const address = staticServer.address();
      if (address === null || typeof address === 'string') throw new Error('no listen address');
      const url = `http://127.0.0.1:${address.port}/`;

      // Browser half — the same composition the other browser suites drive.
      launchRoot = await mkLaunchRoot();
      const store = new InMemoryInteractionStore();
      const authoritySource = new FakeAuthoritySource();
      provider = new PlaywrightProvider({
        launch: { rootDir: launchRoot, devServices: [siteDevService(url, 'devloop-site')] },
        attachments: {
          write: async () => ({ attachmentId: newEntityId() }),
          open: async () => ({ refused: 'not-found' })
        }
      });
      const service = new BrowserUseService({
        store,
        provider,
        authority: new InteractionAuthority({ source: authoritySource }),
        node: { nodeId: newEntityId(), authorityDomain: 'wp09-devloop' }
      });
      const context: RunContext = {
        runId: newEntityId(),
        subjectId: FAKE_AUTHORITY_ACCOUNT,
        policyRevision: 'policy-wp05',
        grantRef: 'grant-wp05'
      };

      const opened = await service.open({
        scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
        context,
        url
      });
      expect(opened.opened).toBe(true);
      if (!opened.opened) return;
      const { resourceId, binding } = opened;

      /** One verification step: reload the SAME url, observe fresh, apply the one predicate. */
      async function verify(): Promise<Observation> {
        await provider!.navigate(binding, url);
        const observed = await service.observe({
          context,
          resourceId,
          request: { modes: ['dom'] }
        });
        if ('error' in observed) throw new Error(observed.error.message);
        return observed.observation;
      }

      // Before: the bug is present under the fixed conditions.
      const before = await verify();
      const beforePass = findButton(before, '送信する');
      expect(beforePass).toBe(false);
      // The buggy label is what renders instead.
      expect(findButton(before, '送信')).toBe(true);

      // Same-conditions negative control: reloading alone does not fix it —
      // the later pass is attributable to the code fix, not to timing.
      const control = await verify();
      expect(findButton(control, '送信する')).toBe(false);

      // The fix goes through the session-domain project code tools (per-path
      // CAS; a targeted edit, not a blind overwrite).
      const tools = createProjectFileToolsAccess(pgProjectFileToolStorage(pool));
      const fixed = await tools.edit({
        actor,
        sessionId,
        path: 'site/index.html',
        oldString: FIX_OLD,
        newString: FIX_NEW,
        expectedVersion: 1,
        replaceAll: false
      });
      expect(fixed.replacements).toBe(1);
      expect(fixed.file.version).toBe(2);

      // The diff evidence: this span re-materializes the fix, so the working
      // tree diverges from the baseline by exactly the edit.
      const diff = await manager.gitDiff(actor, projectId, { path: 'site/index.html' });
      expect(diff.exitCode).toBe(0);
      const removed = changedLines(diff.stdout.text, '-');
      const added = changedLines(diff.stdout.text, '+');
      expect(removed.join('\n')).toContain(FIX_OLD);
      expect(added.join('\n')).toContain(FIX_NEW);
      expect(removed).toHaveLength(1);
      expect(added).toHaveLength(1);
      const afterStatus = await manager.gitStatus(actor, projectId);
      expect(afterStatus.dirtyFiles).toBe(1);
      expect(afterStatus.entries.some((entry) => entry.includes('site/index.html'))).toBe(true);

      // Same-conditions retest: same url, same predicate, fresh observation.
      const after = await verify();
      const afterPass = findButton(after, '送信する');
      expect(afterPass).toBe(true);
      expect(findButton(after, '送信')).toBe(false);

      // The evidence record ties all of it together (差异与证据关联).
      const evidence: DevLoopEvidence = {
        url,
        condition: CONDITION,
        before: {
          observationId: before.observationId,
          revision: before.revision,
          pass: beforePass
        },
        controlRetest: { pass: false },
        fix: {
          path: 'site/index.html',
          via: 'workspace.files.edit',
          replacements: fixed.replacements,
          version: fixed.file.version
        },
        after: {
          observationId: after.observationId,
          revision: after.revision,
          pass: afterPass
        },
        diff: { path: 'site/index.html', removed, added }
      };
      // One descriptor across every check; distinct observations; monotone revision.
      expect(evidence.condition).toBe(CONDITION);
      expect(evidence.before.observationId).not.toBe(evidence.after.observationId);
      expect(evidence.after.revision).toBeGreaterThan(evidence.before.revision);
      expect(evidence.before.pass).toBe(false);
      expect(evidence.controlRetest.pass).toBe(false);
      expect(evidence.after.pass).toBe(true);
      expect(evidence.diff.added.join('')).not.toContain(FIX_OLD);
    } finally {
      try {
        await provider?.dispose();
      } finally {
        try {
          await new Promise<void>((closed) =>
            staticServer ? staticServer.close(() => closed()) : closed()
          );
        } finally {
          try {
            await api?.app.close();
          } finally {
            try {
              await pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
            } finally {
              await pool.end();
              if (launchRoot) await rmLaunchRoot(launchRoot);
              rmSync(artifactsDirectory, { recursive: true, force: true });
              rmSync(workspaceRoot, { recursive: true, force: true });
            }
          }
        }
      }
    }
  }, 180_000);
});

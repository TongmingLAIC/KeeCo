import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import type { DesktopFileDelivery } from '@keeco/contracts';
import { hostOperatingSystem, shippedDeclaration } from '@keeco/plugins/composition';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import {
  hostPluginBinding,
  setHostPluginEnabled,
  stopHostPluginDuring
} from './helpers/host-plugin.js';
import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';
import { invokeNativePeerTool } from './helpers/native-peer-tool.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

// The provider and system handoff are deterministic. Session, grants, approval and dispatch
// all use the desktop host with a real file outside KeeCo's managed document store.
it('binds desktop OS file tools to the selected session or project directory and the live installation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-os-files-'));
  const folder = join(root, 'selected');
  let chosenDirectory = folder;
  const path = 'notes/source.txt';
  const content = 'private contents of the original file';
  const key = randomBytes(32);
  const presented: DesktopFileDelivery[] = [];
  const committed: DesktopFileDelivery[] = [];
  let cancel = false;
  let beforeConfirmation: (() => Promise<void>) | undefined;
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    await mkdir(join(folder, 'notes'), { recursive: true });
    await writeFile(join(folder, path), content);
    await writeFile(join(root, 'outside.txt'), 'outside the grant');
    host = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_os_files'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        hostProfile: 'desktop',
        admissionRuns: true,
        localPathSearchHome: folder,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated', key }),
          historical: async () => null,
          close: async () => {},
          chooseProjectDirectory: async () => chosenDirectory,
          managedFileActions: async () => ['open', 'reveal', 'share'],
          deliverManagedFile: async (request, authorize) => {
            presented.push(request);
            if (cancel) return { status: 'cancelled' };
            await beforeConfirmation?.();
            return authorize(async () => {
              committed.push(request);
              return { status: request.action === 'reveal' ? 'revealed' : 'opened' };
            });
          }
        }
      }
    );
    const runtime = host;
    const boot = await runtime.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: 'isolated_os_files=' + boot.token
    };
    const post = async (url: string, payload: object, status = 200) => {
      const response = await runtime.app.inject({ method: 'POST', url, headers, payload });
      expect(response.statusCode, response.body).toBe(status);
      return response.json();
    };
    const sessions = await hostPluginBinding(runtime, 'sessions');
    const platform = hostOperatingSystem(process.platform);
    const { sessionId } = await post(
      '/api/v1/sessions',
      {
        title: 'Original file operations',
        commandKey: 'isolated-os-files'
      },
      201
    );
    const session = {
      runtime,
      headers,
      sessionId,
      installationId: sessions.installationId,
      approvalMode: 'always_ask' as const
    };
    const db = runtime.runtime.context.sqliteDatabase;
    const ledger = localRunLedger(db);
    const invoke = async (operation: string, args: object, label: string, projectId?: string) => {
      let runId = '';
      let conversation = '';
      const { sessionId: selectedSession, ...base } = session;
      const target = projectId ? { ...base, projectId } : session;
      const result = await invokeNativePeerTool(target, operation, args, (id, currentSession) => {
        runId = id;
        conversation = currentSession;
      });
      if (!projectId) expect(conversation).toBe(selectedSession);
      const run = await runtime.runs!.store.getRun(runId);
      expect(run?.binding?.tools.find((tool) => tool.capability === operation)?.component).toEqual(
        sessions
      );
      const [call] = (await ledger.loadCorrelations(runId)).filter(
        (row) => row.providerOrTool === operation
      );
      expect(call?.receipt).toMatchObject({
        outcome: 'succeeded',
        result: { value: result, meta: { sessionOutcome: { label } } }
      });
      const timeline = await runtime.app.inject({
        url: `/api/v1/sessions/${conversation}/items`,
        headers
      });
      expect(timeline.statusCode).toBe(200);
      const item = timeline
        .json()
        .items.find(
          (row: { payload: { runId?: string; tool?: string } }) =>
            row.payload.runId === runId && row.payload.tool === operation
        );
      const provider = operation === 'os.share.file' ? 'share' : 'files';
      if (platform !== 'windows' && platform !== 'macos' && platform !== 'linux')
        throw Error(platform);
      expect(item?.payload.activity).toMatchObject({
        outcome: { label },
        toolDisplay: { provider: shippedDeclaration(`${platform}-${provider}`).displayName }
      });
      const approval = await db.query(
        'SELECT status, decided_by FROM agent_run_tool_approvals WHERE run_id=? AND tool_name=?',
        [runId, operation]
      );
      expect(approval.rows).toEqual([{ status: 'approved', decided_by: boot.owner.userId }]);
      const callId = call!.callId.slice('tool:'.length);
      const events = await runtime.pluginPlatform!.store.readStandardResources(
        boot.owner.tenantId,
        'history',
        ({ audits }) =>
          audits.filter(
            (row) =>
              row.action === 'desktop.workspace.file' &&
              row.detail.runId === runId &&
              row.detail.callId === callId
          )
      );
      expect(events).toMatchObject([
        { detail: { status: 'requested' } },
        {
          detail: {
            operation,
            fileVersion: (result as { version: number }).version,
            scope: projectId ? 'project' : 'session-folder',
            ...(projectId ? { projectPermission: 'projects.files.read' } : {}),
            sessionId: conversation,
            permission: 'sessions.files.read'
          }
        }
      ]);
      expect(JSON.stringify(events)).not.toContain(path);
      expect(JSON.stringify(events)).not.toContain(content);
      expect(result).toMatchObject({
        operation,
        runId,
        callId,
        status: events[1]!.detail.status,
        installationId: events[1]!.installationId,
        packageKey:
          '@keeco/plugins/' + platform + (operation === 'os.share.file' ? '-share' : '-files')
      });
      expect(JSON.stringify(result)).not.toContain(content);
      expect(JSON.stringify(result)).not.toContain(await realpath(folder));
      return result;
    };
    const refused = (args: object) =>
      expect(invokeNativePeerTool(session, 'os.files.open', args)).rejects.toThrow(
        /^os\.files\.open: /
      );
    const find = () => invokeNativePeerTool(session, 'local.paths.search', { name: 'source.txt' });
    const expected = {
      matches: [{ kind: 'file', path: join(await realpath(folder), path) }],
      partial: false
    };
    const files = await hostPluginBinding(runtime, platform + '-files');
    if (platform !== 'linux') await setHostPluginEnabled(runtime, files.installationId, false);
    await expect(find()).resolves.toMatchObject(expected);
    const searchBundle =
      platform === 'linux' ? files : await hostPluginBinding(runtime, platform + '-search');
    if (platform !== 'linux') {
      expect(files.installationId).not.toBe(searchBundle.installationId);
      await setHostPluginEnabled(runtime, files.installationId, true);
    }
    // Seal the result before revoking this installation. A session grant alone must
    // never let a completed filesystem read cross the plugin's stop boundary.
    const folders = runtime.runtime.context.localProjectFolders;
    const read = folders.searchPaths.bind(folders);
    const completed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const search = vi.spyOn(folders, 'searchPaths').mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      completed.resolve();
      await release.promise;
      return result;
    });
    const pending = find().catch((error: unknown) => error);
    try {
      await Promise.race([completed.promise, pending]);
      expect(search).toHaveBeenCalledOnce();
      await stopHostPluginDuring(runtime, searchBundle.installationId, release.resolve);
      expect(await pending).toMatchObject({
        message: expect.stringMatching(/^local\.paths\.search: /)
      });
    } finally {
      release.resolve();
      search.mockRestore();
      await pending;
    }
    await expect(find()).rejects.toThrow(/^local\.paths\.search: /);
    await setHostPluginEnabled(runtime, searchBundle.installationId, true);
    await expect(find()).resolves.toMatchObject(expected);
    await refused({ path });
    const { selection } = await post('/api/v1/session-folders/choose', {});
    await post(`/api/v1/sessions/${sessionId}/coding-folder`, {
      selectionToken: selection.token
    });
    await expect(find()).rejects.toThrow(/^local\.paths\.search: /);
    const inspected = await invoke('os.files.inspect', { path }, '已核对文件信息');
    expect(inspected).toMatchObject({ status: 'inspected', sizeBytes: Buffer.byteLength(content) });
    const { version, installationId } = inspected as { version: number; installationId: string };
    expect(version).toBeGreaterThan(0);
    expect(presented).toHaveLength(0);
    const selected = { path, expectedVersion: version };
    expect(await invoke('os.files.reveal', selected, '已在文件管理器中定位')).toMatchObject({
      status: 'revealed',
      version,
      installationId
    });
    const directory = await stat(folder, { bigint: true });
    const file = await stat(join(folder, path), { bigint: true });
    expect(committed).toEqual([
      {
        action: 'reveal',
        parts: ['notes', 'source.txt'],
        workspace: {
          root: await realpath(folder),
          dev: String(directory.dev),
          ino: String(directory.ino),
          fileDev: String(file.dev),
          fileIno: String(file.ino),
          size: String(file.size),
          mtimeNs: String(file.mtimeNs),
          ctimeNs: String(file.ctimeNs)
        }
      }
    ]);
    cancel = true;
    expect(await invoke('os.files.open', selected, '已取消')).toMatchObject({
      status: 'cancelled'
    });
    cancel = false;
    expect(committed).toHaveLength(1);
    const shared = await invoke(
      'os.share.file',
      selected,
      platform === 'linux' ? '已打开邮件草稿，发送结果未知' : '已打开分享菜单，发送结果未知'
    );
    expect(shared).toMatchObject({ status: 'opened', version, deliveryConfirmed: false });
    expect(committed.map((request) => request.action)).toEqual(['reveal', 'share']);
    expect(presented.map((request) => request.action)).toEqual(['reveal', 'open', 'share']);
    await refused({ path: '../outside.txt' });
    beforeConfirmation = () => writeFile(join(folder, path), 'edited by the owner');
    expect(await invoke('os.files.open', { path }, '原文件已变化，未继续操作')).toMatchObject({
      status: 'changed'
    });
    beforeConfirmation = undefined;
    expect(committed).toHaveLength(2);
    await refused(selected);
    const stale = await runtime.pluginPlatform!.store.readStandardResources(
      boot.owner.tenantId,
      'history',
      ({ audits }) =>
        audits.findLast(
          (row) =>
            row.action === 'desktop.workspace.file' && row.detail.operation === 'os.files.open'
        )
    );
    expect(stale?.detail.status).toBe('changed');
    expect(presented).toHaveLength(4);
    await setLocalPluginAvailability(runtime, headers, boot.owner.ownerId, 'projects', [
      'projects.files.read'
    ]);
    chosenDirectory = join(root, 'project');
    await mkdir(join(chosenDirectory, 'notes'), { recursive: true });
    await writeFile(join(chosenDirectory, path), 'project original');
    const chosen = await post('/api/v1/projects/local-folder/choose', {});
    const { project } = await post('/api/v1/projects/local-folder/create', {
      name: 'Local files',
      commandKey: 'isolated-os-files-project',
      selectionToken: chosen.selection.token
    });
    expect(await invoke('os.files.open', { path }, '已交给默认应用', project.id)).toMatchObject({
      status: 'opened',
      sizeBytes: Buffer.byteLength('project original')
    });
    expect(committed.at(-1)).toMatchObject({
      action: 'open',
      workspace: { root: await realpath(chosenDirectory) }
    });
    await setHostPluginEnabled(runtime, installationId, false);
    await refused({ path });
    expect(presented).toHaveLength(5);
    expect(await readFile(join(folder, path), 'utf8')).toBe('edited by the owner');
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

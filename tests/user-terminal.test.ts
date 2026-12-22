import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, realpath, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { UserTerminalService } from '@keeco/plugins/user-terminal';
import type { UserTerminalFrame } from '@keeco/contracts';
import { terminalTestPlugin } from '../packages/plugins/src/modules/user-terminal/tests/plugin.js';
describe.skipIf(process.platform === 'win32')('POSIX native terminal', () => {
  let root: string, db: SqliteDatabase, service: UserTerminalService, shell: string;
  let plugin: ReturnType<typeof terminalTestPlugin>;
  const actor = { ownerId: newEntityId(), tenantId: newEntityId(), userId: newEntityId() };
  let allowed = true;
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-terminal-test-')));
    db = await SqliteDatabase.open(join(root, 'data.sqlite'));
    const owner = await ensureTestLocalOwner(db);
    Object.assign(actor, owner);
    plugin = terminalTestPlugin(owner);
    service = new UserTerminalService({
      db,
      plugin,
      homeDirectory: root,
      available: async () => true,
      authorize: async () => ({
        directory: root,
        validate: async () => {
          if (!allowed) throw new Error('revoked');
        }
      })
    });
    await service.initialize();
    const discovered = (await service.environment(actor, {})).shells;
    shell = (discovered.find((s) => basename(s.path) === 'bash') ?? discovered[0])!.path;
  });
  afterAll(async () => {
    try {
      await service?.dispose();
    } finally {
      await db?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  const read = (id: string, after?: number, lease?: string) =>
    service.operate(actor, id, {
      action: 'read',
      ...(after === undefined ? {} : { after }),
      ...(lease ? { lease } : {})
    }) as Promise<UserTerminalFrame>;
  const attach = async (id: string, takeControl = false) =>
    ((await service.operate(actor, id, { action: 'attach', takeControl })) as { lease: string })
      .lease;
  const wait = async (test: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await test()) return;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('Timed out');
  };
  it('runs a real PTY, recovers screen, keeps one controller and never repeats creation', async () => {
    plugin.operations.length = 0;
    await service.environment(actor, {});
    const input = { requestKey: 'once', shell };
    const [info, again] = await Promise.all([
      service.create(actor, input),
      service.create(actor, input)
    ]);
    expect(again.id).toBe(info.id);
    expect(info.id).toMatch(/^[\da-f-]{14}7/);
    await service.operate(actor, info.id, { action: 'rename', title: 'shell' });
    expect((await service.list(actor, {})).terminals[0]?.title).toBe('shell');
    const lease = await attach(info.id);
    expect(await attach(info.id)).toBeNull();
    await service.operate(actor, info.id, {
      action: 'write',
      lease,
      data: "printf '终端验收_%s\\n' OK; test -t 0 && printf 'PTY_%s\\n' YES\r"
    });
    await wait(async () => (await read(info.id)).frame!.data.includes('PTY_YES'));
    const frame = await read(info.id, undefined, lease);
    expect(frame.writable).toBe(true);
    expect(frame.frame?.data).toContain('终端验收_OK');
    expect((await read(info.id, frame.sequence)).frame).toBeNull();
    await expect(
      service.operate({ ...actor, ownerId: newEntityId() }, info.id, { action: 'read' })
    ).rejects.toMatchObject({ status: 404 });
    const next = await attach(info.id, true);
    await expect(
      service.operate(actor, info.id, { action: 'write', lease, data: 'bad\r' })
    ).rejects.toMatchObject({ code: 'terminal_control_lost' });
    await service.operate(actor, info.id, { action: 'resize', lease: next, cols: 100, rows: 32 });
    expect((await read(info.id, frame.sequence)).frame?.type).toBe('snapshot');
    await service.operate(actor, info.id, {
      action: 'write',
      lease: next,
      data: "printf '\\033[6n'; if IFS= read -r -s -d R -t 2 reply; then printf 'REPORT_%s\\n' OK; fi\r"
    });
    await service.operate(actor, info.id, { action: 'detach', lease: next });
    await wait(async () => (await read(info.id)).frame!.data.includes('REPORT_OK'));
    expect((await read(info.id)).info.state).toBe('running');
    await service.operate(actor, info.id, { action: 'close' });
    await expect(service.create(actor, input)).rejects.toMatchObject({ code: 'terminal_closed' });
    expect(new Set(plugin.operations)).toEqual(
      new Set([
        'terminal.environment',
        'terminal.create',
        'terminal.rename',
        'terminal.list',
        'terminal.attach',
        'terminal.write',
        'terminal.read',
        'terminal.resize'
      ])
    );
  });
  it.for(['bash', 'zsh'] as const)(
    'closes %s job-control children and permits cleanup after revocation',
    async (shellName, ctx) => {
      const jobShell = (await service.environment(actor, {})).shells.find(
        (candidate) => basename(candidate.path) === shellName
      )?.path;
      if (!jobShell) {
        ctx.skip();
        return;
      }
      const info = await service.create(actor, {
        requestKey: `job:${shellName}`,
        shell: jobShell
      });
      const lease = await attach(info.id);
      await service.operate(actor, info.id, {
        action: 'write',
        lease,
        data: 'sleep 120 & echo $! > child.pid\r'
      });
      await wait(async () => {
        try {
          return (await readFile(join(root, 'child.pid'), 'utf8')).trim().length > 0;
        } catch {
          return false;
        }
      });
      const pid = Number((await readFile(join(root, 'child.pid'), 'utf8')).trim());
      allowed = false;
      await expect(
        service.operate(actor, info.id, { action: 'write', lease, data: 'echo denied\r' })
      ).rejects.toThrow('revoked');
      await service.operate(actor, info.id, { action: 'close' });
      expect(() => process.kill(pid, 0)).toThrow();
      allowed = true;
      expect((await read(info.id)).info.exitCode).not.toBeNull();
      await rm(join(root, 'child.pid'), { force: true });
    }
  );
  it('rejects arbitrary shell paths and oversized UTF-8 input without executing it', async () => {
    await expect(
      service.create(actor, { requestKey: 'bad-shell', shell: '/tmp/untrusted' })
    ).rejects.toMatchObject({ code: 'terminal_shell_unavailable' });
    const info = await service.create(actor, { requestKey: 'input-limit', shell });
    const lease = await attach(info.id);
    await expect(
      service.operate(actor, info.id, { action: 'write', lease, data: '中'.repeat(6000) })
    ).rejects.toMatchObject({ status: 413 });
    await service.operate(actor, info.id, { action: 'close' });
    const audit = await db.query('SELECT event FROM user_terminal_events');
    expect(audit.rows.some((row) => row.event === 'closed')).toBe(true);
  });
  it('refuses control and cached output from a previous installation revision', async () => {
    const input = { requestKey: 'revision', shell };
    const info = await service.create(actor, input);
    const lease = await attach(info.id);
    plugin.binding.controlVersion++;
    expect((await service.list(actor, {})).terminals).toEqual([]);
    await expect(service.create(actor, input)).rejects.toMatchObject({
      code: 'terminal_plugin_unavailable'
    });
    await expect(read(info.id)).rejects.toMatchObject({ code: 'terminal_plugin_unavailable' });
    await expect(
      service.operate(actor, info.id, { action: 'write', lease, data: 'echo denied\r' })
    ).rejects.toMatchObject({ code: 'terminal_plugin_unavailable' });
    await service.operate(actor, info.id, { action: 'detach', lease });
    await service.operate(actor, info.id, { action: 'close' });
  });
  it('keeps audit context but does not resurrect a shell after service restart', async () => {
    const info = await service.create(actor, { requestKey: 'restart-boundary', shell });
    await service.dispose();
    const restarted = new UserTerminalService({
      db,
      plugin,
      homeDirectory: root,
      available: async () => true,
      authorize: async () => ({ directory: root, validate: async () => {} })
    });
    await restarted.initialize();
    try {
      expect((await restarted.list(actor, {})).terminals).toEqual([]);
      await expect(restarted.operate(actor, info.id, { action: 'read' })).rejects.toMatchObject({
        status: 404
      });
      const events = await db.query(
        'SELECT context_json FROM user_terminal_events WHERE terminal_id = ?',
        [info.id]
      );
      expect(JSON.parse(String(events.rows[0]!.context_json))).toMatchObject({
        shell,
        directory: root,
        pluginVersion: '0.1.0',
        installationId: plugin.binding.installationId,
        controlVersion: plugin.binding.controlVersion
      });
    } finally {
      await restarted.dispose();
    }
  });
});

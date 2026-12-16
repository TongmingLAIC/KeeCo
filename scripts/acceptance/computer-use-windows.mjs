import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { newEntityId } from '@keeco/ids';
import { buildWindowsComputer } from '../release/build-computer-windows.mjs';

const fixture = `using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

sealed class Fixture : Form
{
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);

    sealed class Field : TextBox
    {
        protected override void WndProc(ref Message message)
        {
            if (message.Msg == 0x20A) { Text = "scrolled-" + Text; return; }
            base.WndProc(ref message);
        }
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    [STAThread]
    static void Main(string[] args)
    {
        if (args[0] == "--controller")
        {
            int pid;
            var valid = GetWindowThreadProcessId(GetForegroundWindow(), out pid) != 0;
            System.IO.File.WriteAllText(args[1], valid ? pid.ToString() : "0");
            return;
        }
        var form = new Fixture {
            Text = args[0], StartPosition = FormStartPosition.Manual,
            Location = new Point(args[1] == "A" ? 48 : 380, 48), ClientSize = new Size(300, 110)
        };
        var field = new Field { Left = 12, Top = 12, Width = 270, Text = "fixture-" + args[1] };
        var button = new Button { Left = 12, Top = 54, Width = 120, Text = "Apply " + args[1] };
        button.Click += delegate { field.Text = "clicked-" + field.Text; };
        form.Controls.Add(field);
        form.Controls.Add(button);
        form.Shown += delegate {
            form.SendToBack();
            form.Activated += delegate { Environment.Exit(3); };
        };
        Application.Run(form);
    }
}`;

async function verify(root) {
  const helper = join(root, 'computer-use.exe');
  const source = join(root, 'Fixture.cs');
  const executable = join(root, 'Fixture.exe');
  const system = process.env.SystemRoot;
  const env = {
    SystemRoot: system,
    WINDIR: system,
    TEMP: root,
    TMP: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root
  };
  const options = { cwd: root, env, timeout: 60000 };
  await buildWindowsComputer(helper);
  await writeFile(source, fixture);
  const compiler = ['Framework64', 'Framework']
    .map((dir) => join(system, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe'))
    .find(existsSync);
  assert(compiler, 'Expected .NET Framework compiler');
  execFileSync(
    compiler,
    [
      '/nologo',
      '/noconfig',
      '/langversion:5',
      '/target:winexe',
      '/reference:System.dll',
      '/reference:System.Drawing.dll',
      '/reference:System.Windows.Forms.dll',
      '/out:' + executable,
      source
    ],
    { ...options, windowsHide: true, stdio: 'inherit' }
  );

  const children = [];
  function start(program, args, windowsHide) {
    const child = spawn(program, args, { ...options, windowsHide, stdio: 'pipe' });
    const closed = once(child, 'close');
    children.push(async () => {
      if (child.exitCode === null) child.kill();
      await closed;
    });
    return child;
  }
  function connect(controller) {
    const driver = start(helper, [String(controller)], true);
    const lines = createInterface({ input: driver.stdout })[Symbol.asyncIterator]();
    return async function request(tool, args = {}) {
      driver.stdin.write(JSON.stringify({ tool, args }) + '\n');
      const line = await lines.next();
      assert(!line.done, 'Windows helper disconnected');
      try {
        return JSON.parse(line.value);
      } catch {
        throw Error('Malformed native response');
      }
    };
  }
  try {
    // Leave the current foreground app alone. Its PID only identifies the excluded controller.
    const controller = join(root, 'controller.pid');
    execFileSync(executable, ['--controller', controller], { ...options, windowsHide: true });
    const request = connect(Number(await readFile(controller, 'utf8')) || process.pid);
    const connection = { desktop_id: newEntityId() };
    const status = await request('check_permissions');
    assert(!status.error, 'Permission probe failed');
    if (status.session_available === false) {
      assert.equal((await request('attach_desktop', connection)).error, 'session_locked');
      process.stderr.write(
        'Verified locked-session refusal. Full test needs an unlocked desktop.\n'
      );
      process.exitCode = 2;
      return;
    }
    const titles = { A: 'KeeCo-' + newEntityId(), B: 'KeeCo-' + newEntityId() };
    for (const key of ['A', 'B']) start(executable, [titles[key], key], false);
    assert(!(await request('attach_desktop', connection)).error, 'Desktop attachment failed');
    const act = (tool, args) => request(tool, { ...connection, human: true, ...args });
    const agent = (tool, args) => request(tool, { ...connection, human: false, fence: 2, ...args });
    const realtime = (tool, args) => agent(tool, { desktop_mode: 'realtime', ...args });
    const mode = async (fence = 2) =>
      (await request('get_control_state', { ...connection, fence })).state;
    const awaitTask = (fence) => request('await_desktop_task', { ...connection, fence });
    const catalog = () =>
      request('get_desktop_state', {
        ...connection,
        catalog_only: true,
        include_screenshot: false
      });
    async function select(key, send = agent) {
      for (let i = 0; i < 40; i++) {
        const list = await send('get_desktop_state', { include_screenshot: false });
        assert(!list.error, 'Window list unavailable');
        const entry = list.elements?.find(
          (node) => node.role === 'AXWindow' && node.label?.includes(titles[key])
        );
        if (entry?.element_token?.startsWith('view-window-')) {
          const selection = await send('click', { element_token: entry.element_token });
          assert(!selection.error, 'Fixture window selection failed');
          return { ...connection, expected_surface_id: entry.element_token };
        }
        await delay(100);
      }
      throw Error('Fixture window unavailable');
    }
    async function inspect(target, value, send = agent) {
      for (let i = 0; i < 20; i++) {
        const state = await send('get_desktop_state', { ...target, include_screenshot: false });
        assert(!state.error, 'Fixture controls unavailable');
        const field = state.elements?.find(
          (node) => node.role === 'AXTextField' && node.value === value
        );
        if (field) return { field, elements: state.elements };
        await delay(100);
      }
      throw Error('Fixture text did not match the expected state');
    }
    const handoff = 'handoff-desktop';
    assert.equal(await mode(), 'background');
    assert.equal((await awaitTask(2)).error, 'foreground_revoked');
    const initial = await catalog();
    assert.equal(initial.elements?.[0]?.element_token, handoff);
    assert.equal(initial.elements[0].role, 'AXButton');
    assert.equal((await agent('click', { element_token: handoff })).error, 'foreground_required');
    assert.equal((await agent('press_key', { key: 'return' })).error, 'foreground_required');
    assert.equal(
      (await realtime('get_desktop_state', { include_screenshot: false })).error,
      'foreground_revoked'
    );
    const first = await select('A');
    const front = 'front-' + first.expected_surface_id;
    await catalog();
    assert.equal((await agent('click', { element_token: front })).error, 'foreground_required');
    const { field } = await inspect(first, 'fixture-A');
    // Only request pixels when the native helper can bind the capture to this exact test window.
    const preview = await request('get_desktop_state', {
      ...first,
      display_only: true,
      include_accessibility_tree: false
    });
    assert(preview.capture_id && preview.jpeg, 'Missing window preview');
    assert.equal(Buffer.from(preview.jpeg, 'base64').subarray(0, 2).toString('hex'), 'ffd8');
    const write = await agent('set_value', { element_token: field.element_token, value: 'edited' });
    assert(!write.error, 'UI Automation edit failed');
    const after = await inspect(first, 'edited');
    const button = after.elements.find(
      (node) => node.role === 'AXButton' && node.label === 'Apply A'
    );
    assert(button, 'Missing fixture button');
    assert(
      !(await agent('click', { element_token: button.element_token })).error,
      'Button invocation failed'
    );
    await inspect(first, 'clicked-edited');

    // Start on a display, then drive both isolated applications under one handoff.
    const display = (await catalog()).elements.find((node) => node.role === 'AXDisplay');
    assert.equal(
      (await act('click', { element_token: display.element_token })).effect,
      'confirmed'
    );
    assert.equal((await catalog()).elements[0].element_token, handoff);
    assert.equal((await act('click', { element_token: handoff, fence: 1 })).effect, 'confirmed');
    assert.equal(await mode(), 'realtime');
    assert.equal(await mode(3), 'background');
    assert.equal((await awaitTask(3)).error, 'foreground_revoked');
    assert.equal(
      (await realtime('click', { element_token: first.expected_surface_id, fence: 3 })).error,
      'foreground_revoked'
    );
    assert.equal(
      (await realtime('get_desktop_state', { include_screenshot: false, fence: 1 })).error,
      'foreground_revoked'
    );
    await select('A', realtime);
    assert.equal((await awaitTask(2)).error, 'foreground_revoked');
    assert.equal(await mode(), 'realtime');
    const beforeScroll = await inspect(first, 'clicked-edited', realtime);
    const shot = await realtime('get_desktop_state', {
      ...first,
      include_accessibility_tree: false
    });
    assert(shot.capture_id && shot.png, 'Missing isolated capture');
    const pixels = Buffer.from(shot.png, 'base64');
    const frame = beforeScroll.field.frame;
    const bounds = shot.window_bounds;
    const scroll = await realtime('scroll', {
      capture_id: shot.capture_id,
      x: Math.floor(
        ((frame.x + frame.width / 2 - bounds.x) * pixels.readUInt32BE(16)) / bounds.width
      ),
      y: Math.floor(
        ((frame.y + frame.height / 2 - bounds.y) * pixels.readUInt32BE(20)) / bounds.height
      ),
      direction: 'down',
      amount: 1
    });
    assert(!scroll.error, 'Directed input failed');
    await inspect(first, 'scrolled-clicked-edited', realtime);
    const second = await select('B', realtime);
    const other = await inspect(second, 'fixture-B', realtime);
    const otherPreview = await request('get_desktop_state', {
      ...second,
      display_only: true,
      include_accessibility_tree: false
    });
    assert(otherPreview.capture_id && otherPreview.jpeg, 'Missing second preview');
    assert.equal(await mode(), 'realtime');
    assert.equal(
      (await realtime('set_value', { element_token: other.field.element_token, value: 'edited-B' }))
        .effect,
      'confirmed'
    );
    await inspect(second, 'edited-B', realtime);
    await catalog();
    assert.equal(await mode(), 'realtime');
    assert.equal(
      (await act('click', { element_token: second.expected_surface_id, fence: 3 })).effect,
      'confirmed'
    );
    assert.equal(await mode(), 'interrupted');
    assert.equal((await awaitTask(2)).error, 'foreground_revoked');
    await catalog();
    assert.equal(
      (await realtime('click', { element_token: first.expected_surface_id })).error,
      'foreground_revoked'
    );
    assert.equal(
      (await realtime('get_desktop_state', { ...second, include_screenshot: false })).error,
      'foreground_revoked'
    );
    assert.equal(await mode(), 'interrupted');
    const stale = await act('click', { capture_id: preview.capture_id, x: 20, y: 20 });
    assert.equal(stale.error, 'px_frame_mismatch');
    await catalog();
    assert.equal((await act('click', { element_token: handoff, fence: 3 })).effect, 'confirmed');
    assert.equal(await mode(4), 'realtime');
    assert.equal((await realtime('await_desktop_task', { fence: 4 })).error, 'foreground_revoked');
    assert.equal((await awaitTask(4)).state, 'ready');
    for (const flag of ['catalog_only', 'display_only', 'human']) {
      const preview = await realtime('get_desktop_state', {
        fence: 4,
        [flag]: true,
        include_screenshot: false
      });
      assert.equal(preview.error, 'foreground_revoked');
      assert.equal(await mode(4), 'ready');
    }
    await catalog();
    assert.equal((await realtime('get_control_state', { fence: 4 })).state, 'ready');
    assert.equal(
      (await realtime('get_desktop_state', { ...second, include_screenshot: false })).error,
      'foreground_revoked'
    );
    assert.equal(await mode(4), 'ready');
    const startTask = await realtime('get_desktop_state', {
      ...second,
      fence: 4,
      include_screenshot: false
    });
    assert.equal(startTask.surface_id, second.expected_surface_id);
    assert.equal(await mode(4), 'realtime');
    assert.equal((await awaitTask(4)).error, 'foreground_revoked');
    await request('cancel_desktop_control', { ...connection, fence: 2 });
    assert.equal(await mode(4), 'realtime');
    await request('cancel_desktop_control', { ...connection, fence: 4 });
    assert.equal(await mode(4), 'interrupted');
    assert(!(await request('detach_desktop', connection)).error, 'Desktop disconnect failed');
    assert((await catalog()).error, 'Detached desktop still allows observations');
    assert(!(await request('attach_desktop', connection)).error, 'Reconnection failed');
    assert.equal(await mode(4), 'background');
    await inspect(await select('A'), 'scrolled-clicked-edited');
    await inspect(await select('B'), 'edited-B');
    assert(!(await request('detach_desktop', connection)).error, 'Desktop disconnect failed');

    const hidden = connect(process.pid);
    assert(
      !(await hidden('attach_desktop', connection)).error,
      'Hidden controller connection failed'
    );
    await hidden('get_desktop_state', {
      ...connection,
      catalog_only: true,
      include_screenshot: false
    });
    const grant = await hidden('click', {
      ...connection,
      human: true,
      fence: 1,
      element_token: handoff
    });
    assert.equal(grant.effect, 'confirmed');
    const pending = { ...connection, fence: 2 };
    assert.equal((await hidden('await_desktop_task', pending)).error, 'foreground_revoked');
    assert.equal((await hidden('get_control_state', pending)).state, 'interrupted');
    assert(
      !(await hidden('detach_desktop', connection)).error,
      'Hidden controller disconnect failed'
    );
    process.stdout.write(
      'Windows background control, task handoff, realtime cross-app input, interruption and disconnect passed.\n'
    );
  } finally {
    await Promise.all(children.map((stop) => stop()));
  }
}

if (process.platform !== 'win32') {
  process.stderr.write('Native Windows verification requires Windows.\n');
  process.exitCode = 2;
} else {
  const root = await mkdtemp(join(tmpdir(), 'keeco-windows-fixture-'));
  try {
    await verify(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
}

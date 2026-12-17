import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { newEntityId } from '@keeco/ids';

// Launch only the disposable bundle discovered inside the helper's temporary home.
const binary =
  process.argv[2] ??
  fileURLToPath(new URL('../../apps/desktop/dist/native/computer-use', import.meta.url));
const root = await mkdtemp(join(tmpdir(), 'keeco-native-window-'));
const appRef = 'org.example.keecofixture.' + newEntityId();
const bundle = join(root, 'Applications', 'Fixture.app', 'Contents');
const source = join(root, 'main.swift');
const app = `import AppKit
let app = NSApplication.shared
let role = CommandLine.arguments.dropFirst().first
app.setActivationPolicy(.accessory)
let window = NSWindow(contentRect:NSRect(x:role == "second" ? 640 : 80,y:80,width:520,height:150),
    styleMask:[.titled,.closable],backing:.buffered,defer:false)
let field = NSTextField(frame:NSRect(x:16,y:54,width:460,height:32))
field.stringValue = role == nil ? "fixture-before" : "fixture-after"
window.title = "KeeCo Computer Use Test"
window.isReleasedWhenClosed = false
window.contentView!.addSubview(field)
let check = NSButton(checkboxWithTitle:"Verify click",target:nil,action:nil)
check.frame = NSRect(x:16,y:10,width:200,height:28)
window.contentView!.addSubview(check)
if role != "controller" { window.orderBack(nil) }
if role != nil {
    FileHandle.standardOutput.write(Data((String(window.windowNumber) + "\\n").utf8))
}
app.run()
`;
async function prepare() {
  await mkdir(join(bundle, 'MacOS'), { recursive: true });
  await writeFile(source, app);
  await writeFile(
    join(bundle, 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${appRef}</string>
<key>CFBundleExecutable</key><string>Fixture</string>
<key>CFBundleName</key><string>Fixture</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>`
  );
  execFileSync('/usr/bin/swiftc', [source, '-o', join(bundle, 'MacOS', 'Fixture')], {
    timeout: 60000
  });
  execFileSync('/usr/bin/codesign', ['--force', '-s', '-', join(bundle, '..')]);
}
function start(controller = undefined) {
  const helper = spawn(binary, controller ? [String(controller)] : [], {
    env: { HOME: root, CFFIXED_USER_HOME: root, LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: controller ? 20000 : 100000
  });
  const closed = once(helper, 'close');
  const lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
  const request = async (tool, args = {}) => {
    helper.stdin.write(JSON.stringify({ tool, args }) + '\n');
    const line = await lines.next();
    assert(!line.done, 'Native helper disconnected');
    return JSON.parse(line.value);
  };
  return {
    request,
    pid: helper.pid,
    async stop() {
      helper.stdin.end();
      await closed;
    }
  };
}

async function verifyDesktop() {
  const fixtures = [];
  async function create(role) {
    const child = spawn(join(bundle, 'MacOS', 'Fixture'), [role], {
      env: { HOME: root, CFFIXED_USER_HOME: root },
      timeout: 25000
    });
    const closed = once(child, 'close');
    fixtures.push(async () => {
      child.kill();
      await closed;
    });
    const line = await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next();
    assert(!line.done);
    return { pid: child.pid, window_id: Number(line.value), child, closed };
  }
  try {
    const controller = await create('controller');
    const second = await create('second');
    const target = await create('window');
    await verifyAttached(controller.pid, target, second);
    assert.equal(target.child.exitCode, null);
  } finally {
    for (const stop of fixtures) await stop();
  }
}
async function verifyAttached(controller, target, second) {
  const { request, stop } = start(controller);
  const connection = { desktop_id: newEntityId() };
  const catalog = { ...connection, include_screenshot: false, catalog_only: true };
  const first = 'view-window-' + target.pid + '-' + target.window_id;
  const otherWindow = 'view-window-' + second.pid + '-' + second.window_id;
  const realtime = { ...connection, desktop_mode: 'realtime', fence: 2 };
  const mode = async () => (await request('get_control_state', { ...connection, fence: 2 })).state;
  const rejectWaiting = async (fence) => {
    const result = await request('await_desktop_task', { ...connection, fence });
    assert.equal(result.error, 'foreground_revoked');
  };
  const select = async (token) => {
    const list = await request('get_desktop_state', catalog);
    assert(!list.error, list.error);
    const entry = list.elements.find((x) =>
      token ? x.element_token === token : x.role === 'AXDisplay'
    );
    assert(entry, 'Expected desktop target unavailable');
    const result = await request('click', {
      ...connection,
      human: true,
      element_token: entry.element_token
    });
    assert.equal(result.effect, 'confirmed', result.error);
  };
  try {
    const attached = await request('attach_desktop', connection);
    assert(!attached.error, attached.error);
    assert.equal(
      (await request('get_desktop_state', { desktop_id: newEntityId(), include_screenshot: false }))
        .error,
      'unknown_desktop'
    );
    assert.equal(await mode(), 'background');
    await rejectWaiting(2);
    assert.equal(
      (await request('get_desktop_state', { ...realtime, include_screenshot: false })).error,
      'foreground_revoked'
    );
    assert.equal(
      (await request('press_key', { ...connection, key: 'return' })).error,
      'foreground_required'
    );
    const handoff = { ...connection, element_token: 'handoff-desktop', fence: 1 };
    assert.equal(
      (await request('get_desktop_state', catalog)).elements[0]?.element_token,
      handoff.element_token
    );
    assert.equal((await request('click', handoff)).error, 'foreground_required');
    await select(first);
    let field;
    for (let attempt = 0; attempt < 10 && !field; attempt++) {
      const state = await request('get_desktop_state', {
        ...connection,
        include_screenshot: false
      });
      assert(!state.error, state.error);
      assert.equal(state.surface_id, 'view-window-' + target.pid + '-' + target.window_id);
      field = state.elements.find((x) => x.value === 'fixture-after');
      if (!field) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert(field);
    const preview = await request('get_desktop_state', {
      ...connection,
      display_only: true,
      expected_surface_id: first,
      include_accessibility_tree: false
    });
    assert(!preview.error, preview.error);
    assert.equal(Buffer.from(preview.jpeg, 'base64').subarray(0, 2).toString('hex'), 'ffd8');
    const input = await request('set_value', {
      ...connection,
      human: false,
      element_token: field.element_token,
      value: 'attached'
    });
    assert(!input.error, input.error);
    const after = await request('get_desktop_state', { ...connection, include_screenshot: false });
    assert(after.elements.some((x) => x.value === 'attached'));
    const checkbox = after.elements.find((x) => x.role === 'AXCheckBox');
    assert(checkbox?.frame);
    const bounds = preview.window_bounds;
    const click = {
      ...connection,
      human: true,
      capture_id: preview.capture_id,
      x: Math.round((checkbox.frame.x - bounds.x + 8) * 2),
      y: Math.round((checkbox.frame.y - bounds.y + checkbox.frame.height / 2) * 2)
    };
    const receipt = await request('click', click);
    assert(!receipt.error, receipt.error);
    let checked = false;
    for (let n = 0; n < 10 && !checked; n++) {
      const updated = await request('get_desktop_state', {
        ...connection,
        include_screenshot: false
      });
      checked = updated.elements.some((x) => x.role === 'AXCheckBox' && x.value === '1');
      if (!checked) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert(checked, 'Click was not confirmed by the fixture');
    const snapshot = await request('get_desktop_state', {
      ...connection,
      expected_surface_id: first,
      include_accessibility_tree: false
    });
    assert(snapshot.png && snapshot.capture_id, snapshot.error);
    await select();
    await request('get_desktop_state', catalog);
    assert.equal((await request('click', { ...handoff, human: true })).effect, 'confirmed');
    await rejectWaiting(3);
    assert.equal(await mode(), 'realtime');
    assert.equal(
      (await request('get_desktop_state', { ...realtime, fence: 3, include_screenshot: false }))
        .error,
      'foreground_revoked'
    );
    for (const token of [first, otherWindow]) {
      const listing = await request('get_desktop_state', {
        ...realtime,
        include_screenshot: false
      });
      assert(!listing.error, listing.error);
      assert(!listing.elements.some((row) => row.element_token === handoff.element_token));
      assert(listing.elements.some((row) => row.element_token === token));
      assert.equal(
        (await request('click', { ...realtime, element_token: token })).effect,
        'confirmed'
      );
      const window = await request('get_desktop_state', {
        ...realtime,
        expected_surface_id: token,
        include_screenshot: false
      });
      assert.equal(window.surface_id, token, window.error);
      const input = window.elements.find(
        (row) => row.value === (token === first ? 'attached' : 'fixture-after')
      );
      assert(input);
      assert.equal(
        (
          await request('set_value', {
            ...realtime,
            element_token: input.element_token,
            value: 'realtime'
          })
        ).effect,
        'confirmed'
      );
      const image = await request('get_desktop_state', {
        ...realtime,
        expected_surface_id: token,
        include_accessibility_tree: false
      });
      assert(image.capture_id, image.error);
      const scroll = await request('scroll', {
        ...realtime,
        capture_id: image.capture_id,
        x: 32,
        y: 80,
        direction: 'down',
        amount: 1
      });
      assert(!scroll.error, scroll.error);
      await rejectWaiting(2);
      await request('get_desktop_state', catalog);
      assert.equal(await mode(), 'realtime');
    }
    await request('cancel_desktop_control', { ...connection, fence: 3 });
    assert.equal(await mode(), 'realtime');
    await request('cancel_desktop_control', { ...connection, fence: 2 });
    assert.equal(await mode(), 'interrupted');
    await select();
    await rejectWaiting(2);
    assert.equal(
      (await request('get_desktop_state', { ...realtime, include_screenshot: false })).error,
      'foreground_revoked'
    );
    assert.equal(
      (await request('press_key', { ...realtime, key: 'return' })).error,
      'foreground_revoked'
    );
    await select(otherWindow);
    second.child.kill();
    await second.closed;
    const closed = await request('get_desktop_state', { ...connection, include_screenshot: false });
    assert.equal(closed.surface_closed, true);
    assert(closed.elements.some((node) => node.element_token === first));
    assert.equal((await request('click', click)).error, 'px_frame_mismatch');
    // The disposable controller never takes focus, so it cannot authorize idle prompt entry.
    await request('get_desktop_state', catalog);
    assert.equal(
      (await request('click', { ...handoff, human: true, fence: 3 })).effect,
      'confirmed'
    );
    await rejectWaiting(4);
    assert.equal(
      (await request('get_control_state', { ...connection, fence: 4 })).state,
      'interrupted'
    );
    await rejectWaiting(4);
    assert.deepEqual(await request('detach_desktop', connection), {});
    assert.equal((await request('get_desktop_state', catalog)).error, 'unknown_desktop');
  } finally {
    await stop();
  }
}

async function verify() {
  const helper = start();
  const { request } = helper;
  let pid;
  try {
    const status = await request('check_permissions');
    if (!status.session_available || !status.accessibility || !status.screen_recording) {
      const refusal = await request('launch_app', { bundle_id: appRef });
      assert(['session_locked', 'permission_required'].includes(refusal.error));
      process.stderr.write('Native window test blocked. Verified refusal ' + refusal.error + '\n');
      process.exitCode = 2;
      return;
    }
    await prepare();
    const listed = await request('list_apps');
    assert(listed.apps.some((a) => a.bundle_id === appRef));
    const opened = await request('launch_app', { bundle_id: appRef });
    assert(!opened.error, opened.error);
    pid = opened.pid;
    const target = { pid, window_id: opened.windows[0].window_id };
    const snapshot = await request('get_window_state', target);
    assert(!snapshot.error, snapshot.error);
    assert.equal(
      Buffer.from(snapshot.png, 'base64').subarray(0, 8).toString('hex'),
      '89504e470d0a1a0a'
    );
    const field = snapshot.elements.find((x) => x.value === 'fixture-before');
    assert(field);
    const preview = await request('get_window_state', {
      ...target,
      display_only: true,
      include_accessibility_tree: false
    });
    assert(preview.png && !preview.elements);
    const input = { ...target, element_token: field.element_token, value: 'fixture-after' };
    const receipt = await request('set_value', input);
    assert(!receipt.error, receipt.error);
    const after = await request('get_window_state', { ...target, include_screenshot: false });
    assert(after.elements.some((x) => x.value === 'fixture-after'));
    assert.equal((await request('set_value', input)).error, 'stale_element');
    assert.equal((await request('click', { ...target, window_id: 0 })).error, 'unowned_window');
  } finally {
    try {
      if (pid) assert.deepEqual(await request('kill_app', { pid }), {});
    } finally {
      await helper.stop();
    }
  }
  await verifyDesktop();
  process.stdout.write(
    'Native window, background input, cross-app handoff, interruption, preview, stale frame and disconnect passed.\n'
  );
}
try {
  await verify();
} finally {
  await rm(root, { recursive: true, force: true });
}

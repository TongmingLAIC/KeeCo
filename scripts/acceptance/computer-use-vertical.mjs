// WP08 最小可运行 macOS Computer Use 纵向真实验收 (handoff 指令③ 优先级 C)。
//
// What this proves, against the REAL machine and the REAL pinned driver —
// no scripted client, no mock provider:
//   A. provenance — the on-disk cua-driver binary hashes to the manifest pin
//      (config driverSha256 anchor), or the run is BLOCKED, never skipped;
//   B. driver liveness — a real no-TCC call (get_screen_size) returns
//      structured output through the production CuaDriverCliClient;
//   C. TCC gate honesty — the production provider.describe() probes
//      check_permissions for real:
//        - ungranted: available===false naming BOTH permissions, and
//          ComputerUseService.open refuses capability_unavailable BEFORE any
//          resource row exists. The honest refusal IS the verified behavior;
//          the run passes with status 'tcc-refused-verified' and records the
//          exact user action needed. (--expect-granted turns this into a
//          failure instead.)
//        - granted: continue to D/E.
//   D. cross-process element_token survival (raw CLI): launch → snapshot →
//      click are THREE separate driver processes; tokens/capture_id must
//      survive or the CLI transport cannot ground act on observe. The
//      outcome is recorded either way — a 'denied' here is a real finding
//      that switches the transport decision to MCP stdio persistent, not a
//      silent pass.
//   E. full production vertical (granted only): ComputerUseService over the
//      real provider — open (real launch_app + first observation with ax
//      elements) → act through the operation ledger (click a Calculator
//      button, re-observe, check the display changed) → stop (real kill_app,
//      no leftovers).
//
// Isolation discipline: in-memory interaction store (no database at all, the
// shared dev DB is never touched), synthetic run/account UUIDs, the only OS
// effect is Calculator launched and killed by the pinned driver itself.
//
// Manifest schema (computer-use-vertical/1):
//   {
//     at, driver: {path, sha256, version}, screen: {w, h} | null,
//     tcc: {accessibility, screenRecording, message},
//     phases: [{id, status, detail?}],
//     crossProcessTokens: 'confirmed' | 'denied' | 'not-reached',
//     vertical: {opened, clicked, displayAfter, stopped} | null,
//     userAction?: string, cleanup: {calculatorKilled}
//   }
//
// Usage:
//   node scripts/acceptance/computer-use-vertical.mjs \
//     [--driver .local/spikes/wp08-cua/dl/cua-driver] \
//     [--expect-granted] [--manifest-dir .local/acceptance]
//
// Exit codes: 0 pass (including the honest TCC-refused pass), 1 real
// failure, 2 BLOCKED (driver missing / digest mismatch).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { newEntityId } from '@keeco/ids';
import { InMemoryInteractionStore, InteractionAuthority } from '@keeco/interaction-runtime';
import { pluginTool } from '../lib/plugin-tools.mjs';
const { ComputerUseService, CuaDriverCliClient, CuaProvider, verifyDriverInstallation } =
  await pluginTool('computer.control');

// ---- args --------------------------------------------------------------------

function argOf(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')
    ? process.argv[index + 1]
    : fallback;
}
const driverPath = argOf('driver', '.local/spikes/wp08-cua/dl/cua-driver');
const expectGranted = process.argv.includes('--expect-granted');
const manifestDir = argOf('manifest-dir', '.local/acceptance');
const DRIVER_VERSION = '0.34.1';
const DRIVER_SHA256 = '56bc881744bfb956d44386e6f6ccb2f6fc7f5cef47be25cc056e08265cdf4c7d';
const APP_BUNDLE = 'com.apple.calculator';
const ACCOUNT = newEntityId();
const RUN = newEntityId();

const manifest = {
  schema: 'computer-use-vertical/1',
  at: new Date().toISOString(),
  driver: { path: driverPath, sha256: null, version: DRIVER_VERSION },
  screen: null,
  tcc: null,
  phases: [],
  crossProcessTokens: 'not-reached',
  vertical: null,
  userAction: null,
  cleanup: { calculatorKilled: null }
};
const phase = (id, status, detail) => {
  manifest.phases.push({ id, status, ...(detail === undefined ? {} : { detail }) });
  process.stdout.write(`[${id}] ${status}${detail === undefined ? '' : ` — ${detail}`}\n`);
};

function finish(code) {
  mkdirSync(manifestDir, { recursive: true });
  const out = `${manifestDir}/computer-use-vertical-manifest.json`;
  writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
  process.stdout.write(`manifest → ${out}\n`);
  process.exit(code);
}

// ---- A. provenance -----------------------------------------------------------

if (!existsSync(driverPath)) {
  phase('provenance', 'BLOCKED', `driver binary not found at ${driverPath}`);
  finish(2);
}
const verdict = await verifyDriverInstallation({
  binaryPath: driverPath,
  expectedSha256: DRIVER_SHA256
});
manifest.driver.sha256 = verdict.ok ? DRIVER_SHA256 : null;
if (!verdict.ok) {
  phase('provenance', 'BLOCKED', `${verdict.reason}: ${verdict.detail}`);
  finish(2);
}
phase('provenance', 'verified', `sha256 ${DRIVER_SHA256.slice(0, 16)}… matches the manifest pin`);

const client = new CuaDriverCliClient({
  binaryPath: driverPath,
  timeoutMs: 60_000,
  ...(argOf('socket', null) ? { socketPath: argOf('socket', null) } : {})
});
const attachments = {
  async write(input) {
    const attachmentId = newEntityId();
    mkdirSync(manifestDir, { recursive: true });
    writeFileSync(`${manifestDir}/${attachmentId}.png`, input.bytes);
    return { attachmentId };
  },
  async open() {
    return { refused: 'not-found' };
  }
};
const provider = new CuaProvider({ client, version: DRIVER_VERSION, attachments });

// ---- B. driver liveness -------------------------------------------------------
// Real-machine fact learned 2026-10-16: on an UNGRANTED machine the driver
// answers get_screen_size with permissions_pending too (screen geometry rides
// the screen-capture APIs) — and that answer is itself proof of liveness:
// the pinned binary executed, parsed the call and answered in protocol,
// stating "no action started". Only a transport/tool_error answer fails.

const screen = await client.call('get_screen_size', {});
let screenDims = null;
if (screen.ok) {
  const screenBody = screen.json?.structuredContent ?? screen.json ?? {};
  const width = Number(screenBody.width ?? screenBody.w ?? 0);
  const height = Number(screenBody.height ?? screenBody.h ?? 0);
  if (width > 0 && height > 0) {
    screenDims = { w: width, h: height };
  } else {
    phase(
      'liveness',
      'failed',
      `unstructured screen payload: ${JSON.stringify(screenBody).slice(0, 200)}`
    );
    finish(1);
  }
} else if (screen.kind === 'permission_pending') {
  phase(
    'liveness',
    'verified',
    `binary answers in protocol but TCC-pending: ${screen.message.slice(0, 160)}`
  );
} else {
  phase('liveness', 'failed', `get_screen_size failed (${screen.kind}): ${screen.message}`);
  finish(1);
}
if (screenDims) {
  manifest.screen = screenDims;
  phase('liveness', 'verified', `real display ${screenDims.w}×${screenDims.h}`);
}

// ---- C. TCC gate (production provider probe) -----------------------------------

const capabilities = await provider.describe();
manifest.tcc = {
  accessibility:
    capabilities.permissionStates.find((p) => p.permission === 'accessibility')?.state ?? 'unknown',
  screenRecording:
    capabilities.permissionStates.find((p) => p.permission === 'screen_capture')?.state ??
    'unknown',
  message: capabilities.availabilityReason ?? ''
};
const store = new InMemoryInteractionStore();
const service = new ComputerUseService({
  store,
  provider,
  authority: new InteractionAuthority({
    source: {
      async resolve({ runId }) {
        return {
          facts: {
            accountId: ACCOUNT,
            policyRevision: 'acceptance-wp08',
            grantRef: `acceptance:${runId}`,
            selection: {}
          },
          epoch: 'acceptance-1'
        };
      },
      async currentEpoch() {
        return 'acceptance-1';
      }
    }
  }),
  node: { nodeId: newEntityId(), authorityDomain: 'acceptance-wp08' }
});
const runContext = () => ({
  runId: RUN,
  accountId: ACCOUNT,
  policyRevision: 'acceptance-wp08',
  grantRef: 'acceptance'
});

if (!capabilities.available) {
  const refused = await service.open({
    scope: { tenantId: newEntityId(), workspaceId: newEntityId() },
    context: runContext(),
    appRef: APP_BUNDLE
  });
  // The zero-side-effect refusal (pinned in computer-service.test.ts): the
  // service returns before any resource row; here the observable is the
  // honest error code itself.
  const honest = refused.opened === false && refused.error.code === 'capability_unavailable';
  manifest.userAction =
    'System Settings → Privacy & Security → Accessibility AND Screen Recording → add ' +
    driverPath +
    ', then rerun (optionally with --expect-granted)';
  phase(
    'tcc-gate',
    honest && expectGranted === false ? 'refused-verified' : 'failed',
    honest
      ? `honest refusal before any side effect: capability_unavailable (${manifest.tcc.accessibility}/${manifest.tcc.screenRecording})`
      : `expected capability_unavailable refusal, got ${JSON.stringify(refused).slice(0, 200)}`
  );
  finish(honest && expectGranted === false ? 0 : 1);
}
phase(
  'tcc-gate',
  'granted',
  `Accessibility=${manifest.tcc.accessibility}, Screen Recording=${manifest.tcc.screenRecording} — running the full vertical`
);

// ---- D. cross-process element_token survival (raw CLI, three processes) --------

let rawPid = null;
try {
  const launch = await client.call('launch_app', {
    bundle_id: APP_BUNDLE,
    creates_new_application_instance: true
  });
  if (!launch.ok) throw Object.assign(new Error(`launch_app: ${launch.message}`), { at: 'launch' });
  const launchBody = launch.json?.structuredContent ?? launch.json ?? {};
  rawPid = Number(launchBody.pid ?? 0);
  const windowId = Number(launchBody.windows?.[0]?.window_id ?? 0);
  if (!rawPid || !windowId)
    throw Object.assign(
      new Error(`launch payload without pid/window: ${JSON.stringify(launchBody).slice(0, 200)}`),
      {
        at: 'launch'
      }
    );
  await new Promise((r) => setTimeout(r, 1200)); // let the AX tree settle

  const _foreground = await client.call('bring_to_front', { pid: rawPid, window_id: windowId });
  // A partial focus result is not success; the following exact AX snapshot
  // and real button action independently establish whether input is usable.
  const snapshot = await client.call('get_window_state', {
    pid: rawPid,
    window_id: windowId,
    max_elements: 512,
    include_screenshot: false
  });
  if (!snapshot.ok) throw new Error(`get_window_state: ${snapshot.message}`);
  const state = snapshot.json?.structuredContent ?? snapshot.json ?? {};
  const elements = Array.isArray(state.elements) ? state.elements : [];
  const captureId = state.capture_id;
  const token = elements.find(
    (e) => e.label === '7' && typeof e?.element_token === 'string'
  )?.element_token;
  if (!token || !state.snapshot_id)
    throw new Error(`snapshot without element_token/capture_id (${elements.length} elements)`);

  // THIRD process: consume the token + capture minted by the second.
  const click = await client.call('click', {
    pid: rawPid,
    window_id: windowId,
    delivery_mode: 'foreground',
    element_token: token,
    ...(captureId ? { capture_id: captureId } : {}),
    count: 1
  });
  if (click.ok) {
    manifest.crossProcessTokens = 'confirmed';
    phase(
      'cross-process-tokens',
      'confirmed',
      'element_token + capture_id survived launch→snapshot→click as three separate driver processes'
    );
  } else {
    manifest.crossProcessTokens = 'denied';
    phase(
      'cross-process-tokens',
      'denied',
      `click across processes refused (${click.kind}: ${click.message}) — CLI transport cannot ground act on observe; transport decision moves to MCP stdio persistent`
    );
  }
} catch (error) {
  const atLaunch = error?.at === 'launch';
  manifest.crossProcessTokens = atLaunch ? 'not-reached' : 'denied';
  phase(
    'cross-process-tokens',
    atLaunch ? 'not-reached' : 'denied',
    String(error?.message ?? error)
  );
} finally {
  if (rawPid) {
    const kill = await client.call('kill_app', { pid: rawPid });
    manifest.cleanup.calculatorKilled = kill.ok;
  }
}

// ---- E. full production vertical (service over the real driver) ----------------

const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
const opened = await service.open({ scope, context: runContext(), appRef: APP_BUNDLE });
if (!opened.opened) {
  phase('vertical-open', 'failed', `${opened.error.code}: ${opened.error.message}`);
  finish(1);
}
phase(
  'vertical-open',
  'verified',
  `resource ${opened.resourceId} launched to first observation (${opened.observation.parts.length} parts, ${manifest.crossProcessTokens === 'confirmed' ? 'tokens confirmed live' : 'token survival was denied — act may fail next'})`
);

// Clear saved Calculator state, enter 73, and require a read-only display
// value of 73. Button labels never count as result evidence.
let observation = opened.observation;
let clicked = false;
let displayAfter = null;
try {
  for (const label of ['全部清除', '7', '3']) {
    const ax = observation.parts.find((part) => part.mode === 'ax');
    const target = ax?.nodes.find(
      (node) =>
        node.axRole === 'AXButton' &&
        (node.label === label ||
          (label === '全部清除' && ['AC', 'All Clear', '清除'].includes(node.label)))
    );
    if (!target) throw new Error(`missing Calculator button ${label}`);
    const resource = await store.getResource(opened.resourceId);
    const activation = await store.currentActivation(opened.resourceId);
    const lease = (await store.listResourceLeases(opened.resourceId)).find(
      (entry) => entry.status === 'active'
    );
    const binding = {
      ...opened.binding,
      activationId: activation.id,
      generation: Number(activation.generation)
    };
    const previewEnvelope = {
      invocationId: newEntityId(),
      operationId: newEntityId(),
      accountId: ACCOUNT,
      runId: RUN,
      binding,
      leaseId: lease.id,
      fence: Number(resource.fence),
      argsDigest: '0'.repeat(64),
      policyRevision: 'acceptance',
      grantRef: 'acceptance',
      deadline: lease.deadlineAt
    };
    // Watch repeatedly BETWEEN observation and action: this used to replace
    // the live AX snapshot and make the following token stale.
    const previews = [];
    for (let index = 0; index < 3; index++)
      previews.push(await provider.captureLive(binding, previewEnvelope));
    if (
      previews.some((frame) => !frame) ||
      new Set(previews.map((frame) => frame.transform.transformRevision)).size !== 1
    )
      throw new Error('live previews changed stable window geometry');
    manifest.livePreviews = (manifest.livePreviews ?? 0) + previews.length;
    const acted = await service.act({
      context: runContext(),
      resourceId: opened.resourceId,
      invocationId: newEntityId(),
      action: {
        kind: 'activate',
        target: {
          observationId: observation.observationId,
          targetRef: target.ref,
          revision: observation.revision
        }
      }
    });
    if (!('receipt' in acted) || acted.receipt.execution !== 'completed' || acted.withheld)
      throw new Error(JSON.stringify(acted));
    const next = await service.observe({
      context: runContext(),
      resourceId: opened.resourceId,
      request: { modes: ['ax', 'image'] }
    });
    if (!('observation' in next)) throw new Error(JSON.stringify(next));
    observation = next.observation;
  }
  const values = observation.parts.flatMap((part) =>
    part.mode === 'ax'
      ? part.nodes
          .filter((node) => node.axRole === 'AXStaticText')
          .map((node) =>
            (node.valuePreview ?? '')
              .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
              .trim()
          )
      : []
  );
  if (!values.includes('73'))
    throw new Error(`display postcondition failed: ${JSON.stringify(values)}`);
  clicked = true;
  displayAfter = '73';
  manifest.finalObservation = observation;
  phase(
    'vertical-act',
    'verified',
    'clear → 7 → 3 through operation ledger with nine intervening live previews; fresh display equals 73'
  );
} catch (error) {
  phase('vertical-act', 'failed', String(error.message ?? error));
}
manifest.vertical = { opened: true, clicked, displayAfter, stopped: false };

const stopped = await service.stop({ resourceId: opened.resourceId, reason: 'user_stop' });
const stopOk =
  !('error' in stopped) &&
  stopped.close.closed === true &&
  (stopped.close.leftovers ?? []).length === 0;
manifest.vertical.stopped = stopOk;
phase(
  'vertical-stop',
  stopOk ? 'verified' : 'failed',
  stopOk ? 'kill_app clean, no leftovers, row closed' : JSON.stringify(stopped).slice(0, 300)
);

const overallOk = manifest.crossProcessTokens === 'confirmed' && clicked && stopOk;
phase(
  'overall',
  overallOk ? 'pass' : 'recorded-findings',
  overallOk
    ? 'full vertical green on the real machine'
    : 'the vertical completed with honest findings above — see manifest before claiming the CLI transport'
);
finish(overallOk ? 0 : 1);

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BackendSupervisor } from '../apps/desktop/src/backend-supervisor.js';
import {
  BASE_STARTUP_TIMEOUT_MS,
  SLOW_STARTUP_TIMEOUT_MS,
  resolveStartupTimeoutMs
} from '../apps/desktop/src/config-bootstrap.js';
import { desktopText } from '../apps/desktop/src/localization.js';
import {
  fatalPageUrl,
  ringTickScript,
  startupCompleteScript,
  startupPageUrl,
  startupStageScript
} from '../apps/desktop/src/startup-page.js';
import { startupDiagnostic, startupTimeoutCopy } from '../apps/desktop/src/startup-diagnostic.js';
import { readLocalHostStartupStage } from '../packages/contracts/src/local-browser-access.js';

const PAGE_URL = startupPageUrl('zh-CN', '');

type FakeNode = { textContent: string; hidden: boolean; style: Record<string, string> };

/** Minimal DOM/window/Date sandbox; state persists across scripts like the page. */
function makeSandbox() {
  let now = 1_000_000;
  const nodes = new Map<string, FakeNode>();
  const nodeFor = (id: string): FakeNode => {
    let node = nodes.get(id);
    if (!node) {
      node = { textContent: '', hidden: true, style: {} };
      nodes.set(id, node);
    }
    return node;
  };
  const document = { getElementById: nodeFor };
  const window: Record<string, unknown> = {};
  const location = { href: PAGE_URL };
  // The scripts read Date.now() for easing; shadow it for determinism.
  const fakeDate = { now: () => now };
  return {
    window,
    node: (id: string) => nodeFor(id),
    run: (script: string) => {
      new Function('window', 'document', 'location', 'Date', script)(
        window,
        document,
        location,
        fakeDate
      );
    },
    advance: (ms: number) => {
      now += ms;
    }
  };
}

describe('resolveStartupTimeoutMs', () => {
  it('baseline is 180s and slow conditions extend to 300s', () => {
    expect(BASE_STARTUP_TIMEOUT_MS).toBe(180_000);
    expect(SLOW_STARTUP_TIMEOUT_MS).toBe(300_000);
    expect(
      resolveStartupTimeoutMs({ explicitMs: null, createdDataRoot: false, lowDisk: false })
    ).toBe(180_000);
    expect(
      resolveStartupTimeoutMs({ explicitMs: null, createdDataRoot: true, lowDisk: false })
    ).toBe(300_000);
    expect(
      resolveStartupTimeoutMs({ explicitMs: null, createdDataRoot: false, lowDisk: true })
    ).toBe(300_000);
  });

  it('the explicit flag wins even when the data root is fresh or low on disk', () => {
    expect(
      resolveStartupTimeoutMs({ explicitMs: 1_000, createdDataRoot: true, lowDisk: true })
    ).toBe(1_000);
  });
});

describe('readLocalHostStartupStage protocol', () => {
  it('keeps the two shipped stages and adds the module-load sentinel', () => {
    expect(readLocalHostStartupStage({ type: 'local-startup', stage: 'local-data' })).toEqual({
      stage: 'local-data'
    });
    expect(readLocalHostStartupStage({ type: 'local-startup', stage: 'builtin-apps' })).toEqual({
      stage: 'builtin-apps'
    });
    expect(
      readLocalHostStartupStage({ type: 'local-startup', stage: 'module-load-start' })
    ).toEqual({ stage: 'module-load-start' });
  });

  it('accepts builtin-apps-progress only with a usable i/n payload', () => {
    expect(
      readLocalHostStartupStage({
        type: 'local-startup',
        stage: 'builtin-apps-progress',
        progress: { current: 3, total: 17 }
      })
    ).toEqual({ stage: 'builtin-apps-progress', progress: { current: 3, total: 17 } });
    expect(
      readLocalHostStartupStage({ type: 'local-startup', stage: 'builtin-apps-progress' })
    ).toBeNull();
    expect(
      readLocalHostStartupStage({
        type: 'local-startup',
        stage: 'builtin-apps-progress',
        progress: { current: 5, total: 3 }
      })
    ).toBeNull();
    expect(
      readLocalHostStartupStage({
        type: 'local-startup',
        stage: 'builtin-apps-progress',
        progress: { current: '3', total: 17 }
      })
    ).toBeNull();
  });

  it('rejects foreign messages and unknown stages', () => {
    expect(readLocalHostStartupStage({ type: 'local-bootstrap', stage: 'local-data' })).toBeNull();
    expect(readLocalHostStartupStage({ type: 'local-startup', stage: 'interface' })).toBeNull();
    expect(readLocalHostStartupStage(null)).toBeNull();
    expect(readLocalHostStartupStage('local-startup')).toBeNull();
  });
});

describe('startup progress bar page scripts', () => {
  it('starts at zero and eases inside a stage without crossing the cap', () => {
    const page = makeSandbox();
    page.run(startupStageScript(PAGE_URL, 'environment', 'zh-CN'));
    expect(page.node('startup-percent').textContent).toBe('0%');
    expect(page.node('startup-bar-fill').style.width).toBe('0.0000%');
    page.advance(9_000); // 9s of 12s expected: eased 0.45 of the 35 weight
    page.run(ringTickScript(PAGE_URL, 9_000, 180_000, 'zh-CN'));
    const eased = Number(page.node('startup-percent').textContent.replace('%', ''));
    expect(eased).toBeGreaterThan(5);
    expect(eased).toBeLessThanOrEqual(35);
  });

  it('chases stage floors and i/n fractions continuously and never regresses', () => {
    const page = makeSandbox();
    page.run(startupStageScript(PAGE_URL, 'environment', 'zh-CN'));
    page.advance(60_000);
    // Two stages later the chase target is the 60 floor; the long dt lets the
    // shown percent converge there.
    page.run(startupStageScript(PAGE_URL, 'builtin-apps', 'zh-CN'));
    expect(page.node('startup-percent').textContent).toBe('60%');
    // Real progress 3/17 of the builtin-apps weight (60 + 4.41 -> 64).
    page.advance(600);
    page.run(startupStageScript(PAGE_URL, 'builtin-apps', 'zh-CN', { current: 3, total: 17 }));
    expect(page.node('startup-percent').textContent).toBe('64%');
    expect(page.node('startup-detail').textContent).toBe('初始化内置应用 (3/17)');
    // A tick that would ease backwards must not move the shown percent.
    page.advance(0);
    page.run(ringTickScript(PAGE_URL, 0, 180_000, 'zh-CN'));
    expect(page.node('startup-percent').textContent).toBe('64%');
    // A late i/n frame (2/17) must not drag the bar backwards either.
    page.run(startupStageScript(PAGE_URL, 'builtin-apps', 'zh-CN', { current: 2, total: 17 }));
    expect(Number(page.node('startup-percent').textContent.replace('%', ''))).toBe(64);
  });

  it('closes stage-boundary gaps smoothly instead of snapping', () => {
    const page = makeSandbox();
    page.run(startupStageScript(PAGE_URL, 'environment', 'zh-CN'));
    page.advance(60_000);
    page.run(ringTickScript(PAGE_URL, 60_000, 180_000, 'zh-CN'));
    expect(page.node('startup-percent').textContent).toBe('32%');
    // Entering local-data raises the target to its 35 floor; small dt samples
    // must climb toward it in small steps, never land on it in one jump.
    page.run(startupStageScript(PAGE_URL, 'local-data', 'zh-CN'));
    const samples: number[] = [];
    for (let step = 0; step < 6; step++) {
      page.advance(50);
      page.run(ringTickScript(PAGE_URL, 60_000 + (step + 1) * 50, 180_000, 'zh-CN'));
      samples.push(Number(page.node('startup-percent').textContent.replace('%', '')));
    }
    expect(samples[0]).toBeGreaterThan(32);
    expect(samples[0]).toBeLessThan(35);
    for (let step = 1; step < samples.length; step++) {
      const previous = samples[step - 1]!;
      const current = samples[step]!;
      expect(current).toBeGreaterThanOrEqual(previous);
      expect(current - previous).toBeLessThanOrEqual(2);
    }
    expect(samples[samples.length - 1]).toBeLessThanOrEqual(35);
  });

  it('sweeps to a painted 100% on completion without jumping', () => {
    const page = makeSandbox();
    page.run(startupStageScript(PAGE_URL, 'interface', 'zh-CN'));
    page.advance(5_000);
    page.run(ringTickScript(PAGE_URL, 5_000, 180_000, 'zh-CN'));
    const before = Number(page.node('startup-percent').textContent.replace('%', ''));
    expect(before).toBeGreaterThanOrEqual(85);
    expect(before).toBeLessThan(100);
    // rAF-less sandbox: the completion promise parks its resolver; frames are
    // driven by host ticks exactly like the fallback path.
    page.run(startupCompleteScript(PAGE_URL, 'zh-CN'));
    const samples: number[] = [];
    for (let step = 0; step < 12; step++) {
      page.advance(100);
      page.run(ringTickScript(PAGE_URL, 5_000 + (step + 1) * 100, 180_000, 'zh-CN'));
      samples.push(Number(page.node('startup-percent').textContent.replace('%', '')));
    }
    expect(page.window.__startupComplete).toBe(true);
    expect(samples[samples.length - 1]).toBe(100);
    expect(page.node('startup-bar-fill').style.width).toBe('100.0000%');
    for (let step = 1; step < samples.length; step++) {
      const previous = samples[step - 1]!;
      const current = samples[step]!;
      expect(current).toBeGreaterThanOrEqual(previous);
      // No single 100 ms sample may leap the remaining gap in one jump.
      expect(current - previous).toBeLessThanOrEqual(5);
    }
  });

  it('renders localized stage labels and secondary progress', () => {
    const page = makeSandbox();
    page.run(startupStageScript(PAGE_URL, 'local-data', 'en-US'));
    expect(page.node('startup-stage').textContent).toBe('Initializing local data');
    page.run(startupStageScript(PAGE_URL, 'builtin-apps', 'en-US', { current: 1, total: 17 }));
    expect(page.node('startup-detail').textContent).toBe('Preparing built-in apps (1/17)');
  });

  it('caps below 100 before ready and flips the waiting line near the deadline', () => {
    const page = makeSandbox();
    page.run(startupStageScript(PAGE_URL, 'environment', 'zh-CN'));
    page.advance(600_000);
    page.run(startupStageScript(PAGE_URL, 'interface', 'zh-CN'));
    page.advance(600_000);
    page.run(ringTickScript(PAGE_URL, 1_200_000, 180_000, 'zh-CN'));
    const percent = Number(page.node('startup-percent').textContent.replace('%', ''));
    expect(percent).toBeGreaterThanOrEqual(85);
    expect(percent).toBeLessThanOrEqual(99);
    expect(page.node('startup-waiting').hidden).toBe(false);
    expect(page.node('startup-waiting').textContent).toContain('加载界面');
    expect(page.node('startup-waiting').textContent).toContain('1200');
  });

  it('keeps the waiting line hidden early in a normal startup', () => {
    const page = makeSandbox();
    page.run(startupStageScript(PAGE_URL, 'environment', 'zh-CN'));
    page.run(ringTickScript(PAGE_URL, 5_000, 180_000, 'zh-CN'));
    expect(page.node('startup-waiting').hidden).toBe(true);
  });
});

describe('startup timeout attribution copy', () => {
  it('no longer tells users to check disk space on timeout', () => {
    const zh = startupDiagnostic('backend_start_timeout', 'zh-CN');
    expect(zh.message).toContain('启动超时');
    expect(zh.action).not.toContain('磁盘');
    const en = startupDiagnostic('backend_start_timeout', 'en-US');
    expect(en.action.toLowerCase()).not.toContain('disk');
  });

  it('localizes the real-reason composition and waiting line', () => {
    expect(desktopText('仍在等待：{{v0}}，已 {{v1}} 秒', 'en-US', { v0: 'Stage A', v1: 42 })).toBe(
      'Still waiting: Stage A, 42 s elapsed'
    );
    expect(desktopText('日志文件：{{v0}}', 'en-US', { v0: 'D:/logs/backend.log' })).toBe(
      'Log file: D:/logs/backend.log'
    );
  });

  it('fatal page renders attribution detail lines', () => {
    const html = decodeURIComponent(
      fatalPageUrl('backend_start_timeout', 'msg', 'en-US', ['Log file: D:/x.log']).replace(
        /^data:text\/html;charset=utf-8,/,
        ''
      )
    );
    expect(html).toContain('Log file: D:/x.log');
  });

  it('composes the timeout dialog from the real stuck stage and wait', () => {
    const zh = startupTimeoutCopy(
      {
        stage: '初始化内置应用',
        waitedMs: 180_400,
        logPath: 'D:/data/logs/backend.log',
        timeoutMs: 180_000
      },
      'zh-CN'
    );
    expect(zh.message).toContain('启动超时');
    expect(zh.message).toContain('阶段「初始化内置应用」');
    expect(zh.message).toContain('180 秒');
    expect(zh.message).not.toContain('磁盘');
    expect(zh.details).toEqual(['日志文件：D:/data/logs/backend.log']);

    const en = startupTimeoutCopy(
      { stage: 'Preparing built-in apps', waitedMs: 0, logPath: null, timeoutMs: 300_000 },
      'en-US'
    );
    expect(en.message).toContain('stage "Preparing built-in apps"');
    expect(en.message).toContain('300 s');
    expect(en.message.toLowerCase()).not.toContain('disk');
    expect(en.details).toEqual([]);

    const bare = startupTimeoutCopy(
      { stage: null, waitedMs: 0, logPath: null, timeoutMs: 180_000 },
      'zh-CN'
    );
    expect(bare.message).toContain('已等待 180 秒');
    expect(bare.message).not.toContain('阶段「」');
  });
});

describe('supervisor relays progress frames', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes i/n payloads to onStartupStage and records the last stage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-startup-progress-'));
    let ready = false;
    const onStage = vi.fn();
    const server = createServer((_request, response) => {
      response.writeHead(ready ? 200 : 503);
      response.end(JSON.stringify({ ready }));
    });
    let supervisor: BackendSupervisor | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing_test_port');
      const entry = join(root, 'backend.mjs');
      await writeFile(
        entry,
        `process.send({ type: 'local-startup', stage: 'module-load-start' });
         process.send({ type: 'local-startup', stage: 'builtin-apps-progress', progress: { current: 3, total: 17 } });
         process.send({ type: 'local-startup', stage: 'builtin-apps-progress', progress: { current: 'bad', total: 17 } });
         process.send({ type: 'local-startup', stage: 'local-data' });
         process.send({ type: 'local-startup', stage: 'builtin-apps' });
         const keepAlive = setInterval(() => {}, 1000);
         process.once('disconnect', () => clearInterval(keepAlive));
         process.once('SIGTERM', () => process.exit(0));`
      );
      supervisor = new BackendSupervisor({
        platform: process.platform === 'win32' ? 'win32' : 'linux',
        nodeBinary: process.execPath,
        entry,
        args: [],
        cwd: root,
        env: {},
        port: address.port,
        logFile: join(root, 'backend.log'),
        startupTimeoutMs: 15_000,
        drainTimeoutMs: 1_000,
        maxRestarts: 0,
        onStartupStage: (stage, progress) => {
          // Mirror the real backend: readiness follows the stage frames, so
          // no frame races the phase flip away from 'starting'.
          onStage(stage, progress);
          if (stage === 'builtin-apps') ready = true;
        }
      });
      await supervisor.start();
      const calls = onStage.mock.calls;
      expect(calls[0]).toEqual(['module-load-start', undefined]);
      expect(calls[1]).toEqual(['builtin-apps-progress', { current: 3, total: 17 }]);
      // The malformed frame carries no new information.
      expect(
        calls.some((call) => call[0] === 'builtin-apps-progress' && call[1] === undefined)
      ).toBe(false);
      expect(calls[calls.length - 1]).toEqual(['builtin-apps', undefined]);
    } finally {
      await supervisor?.drain();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });

  it('attributes a timed-out startup to the last reported stage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-startup-timeout-'));
    const server = createServer((_request, response) => {
      response.writeHead(503);
      response.end(JSON.stringify({ ready: false }));
    });
    let supervisor: BackendSupervisor | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing_test_port');
      const entry = join(root, 'backend.mjs');
      await writeFile(
        entry,
        `process.send({ type: 'local-startup', stage: 'local-data' });
         const keepAlive = setInterval(() => {}, 1000);
         process.once('disconnect', () => clearInterval(keepAlive));
         process.once('SIGTERM', () => process.exit(0));`
      );
      supervisor = new BackendSupervisor({
        platform: process.platform === 'win32' ? 'win32' : 'linux',
        nodeBinary: process.execPath,
        entry,
        args: [],
        cwd: root,
        env: {},
        port: address.port,
        logFile: join(root, 'backend.log'),
        startupTimeoutMs: 2_000,
        drainTimeoutMs: 1_000,
        maxRestarts: 0
      });
      await expect(supervisor.start()).rejects.toThrow('backend_start_timeout');
      const detail = supervisor.startupTimeoutDetail();
      expect(detail.stage).toBe('local-data');
      expect(detail.waitedMs).toBeGreaterThanOrEqual(2_000);
    } finally {
      await supervisor?.drain();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});

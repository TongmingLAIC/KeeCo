import { desktopTemplate, desktopText, type DesktopLanguage } from './localization.js';

export const lightStartupBackground = '#f7f8fa';
export const darkStartupBackground = '#0f1115';

/**
 * Ordered stage plan behind the startup progress bar. Weights follow the
 * measured cold-start segments of the packaged backend (module load, local
 * data init, built-in app init, interface assembly); `expectedMs` drives the
 * in-stage time easing and is deliberately chosen between the warm and cold
 * measurements so both profiles advance visibly without racing ahead.
 */
const startupStages = {
  environment: { label: '准备运行环境', weight: 35, expectedMs: 12_000 },
  'local-data': { label: '初始化本地数据', weight: 25, expectedMs: 15_000 },
  'builtin-apps': { label: '初始化内置应用', weight: 25, expectedMs: 16_000 },
  interface: { label: '加载界面', weight: 15, expectedMs: 4_000 }
} as const;

export type DesktopStartupStage = keyof typeof startupStages;

const stageOrder = Object.keys(startupStages) as DesktopStartupStage[];
/** Overall percent floor reached when a stage completes. */
const stageFloors = stageOrder.map((_, index) =>
  stageOrder.slice(0, index).reduce((sum, stage) => sum + startupStages[stage].weight, 0)
);
/** Eased fraction never exceeds this inside a stage. */
const STAGE_EASE_CAP = 0.9;
/**
 * Shown percent chases its target with this time constant, so stage-boundary
 * jumps (e.g. the 60 -> 85 interface floor) become fast continuous motion.
 */
const CHASE_TAU_MS = 120;
/** Overall percent cap before the whole startup actually finishes. */
const READY_CAP = 99;

/** Localized stage label; reused by the timeout dialog for stuck-stage attribution. */
export function startupStageLabel(stage: DesktopStartupStage, language: DesktopLanguage): string {
  return desktopText(startupStages[stage].label, language);
}

export function startupPageUrl(language: DesktopLanguage, logo: string): string {
  const text = (source: string) => escapeHtml(desktopText(source, language));
  const first = startupStages.environment.label;
  const label = text('正在启动 KeeCo');
  const mark = logo
    ? '<span class="keeco-startup-mark" aria-hidden="true"></span>'
    : `<strong class="keeco-startup-name">${label}</strong>`;
  const pageVars = logo
    ? `:root { --keeco-startup-logo: url(data:image/svg+xml;base64,${logo}); }\n`
    : '';
  return staticPageUrl(
    language,
    '正在启动 KeeCo',
    `<div class="keeco-startup" role="status" aria-label="${label}">
      ${mark}
      <div class="startup-progress">
        <div class="startup-bar" aria-hidden="true"><span class="startup-bar-fill" id="startup-bar-fill"></span></div>
        <p class="startup-caption"><span id="startup-percent">0%</span><span id="startup-stage">${text(first)}</span></p>
      </div>
      <p id="startup-detail" hidden></p>
      <p id="startup-waiting" hidden></p>
      <p id="startup-status" class="visually-hidden" role="status">${text(first)}</p>
    </div>`,
    pageVars
  );
}

/**
 * Advance the bar to a stage. The page keeps its own state object between
 * executeJavaScript calls (page CSP blocks inline scripts, so the host carries
 * the renderer in each payload; a requestAnimationFrame loop installed on first
 * payload then advances the bar per frame). Stage changes only move the chase
 * target; the shown percent is monotonic and never snaps.
 */
export function startupStageScript(
  url: string,
  stage: DesktopStartupStage,
  language: DesktopLanguage,
  progress?: { current: number; total: number }
): string {
  const index = stageOrder.indexOf(stage);
  const payload = JSON.stringify({ index, progress: progress ?? null });
  return `${barRenderer(language)}
    (() => {
    if (location.href !== ${JSON.stringify(url)}) return;
    const state = (window.__startup ??= {
      index: 0, enteredAt: Date.now(), fraction: 0, shown: 0, progress: null
    });
    const next = ${payload};
    if (next.index <= state.index) {
      // Same stage again (e.g. i/n frames): only the real fraction may move.
      state.progress = next.progress ?? state.progress;
    } else {
      state.index = next.index;
      state.enteredAt = Date.now();
      state.fraction = 0;
      state.progress = next.progress;
    }
    startStartupLoop();
    renderStartup();
  })()`;
}

/**
 * Elapsed/waiting driver from the host once per second. Per-frame easing lives
 * in the page's rAF loop; this tick keeps the waiting line exact even when the
 * tab throttles frames, and is the only mover in sandboxed (rAF-less) tests.
 */
export function ringTickScript(
  url: string,
  elapsedMs: number,
  timeoutMs: number,
  language: DesktopLanguage
): string {
  return `${barRenderer(language)}
    (() => {
    if (location.href !== ${JSON.stringify(url)}) return;
    window.__startupElapsed = ${JSON.stringify(elapsedMs)};
    window.__startupTimeoutMs = ${JSON.stringify(timeoutMs)};
    startStartupLoop();
    renderStartup();
  })()`;
}

/**
 * Close-out: sweep the bar from wherever it is to 100% before the host swaps
 * in the client. Resolves once the full bar paints (or parks its resolver
 * where a rAF-less sandbox can fire it); the host races a timeout so a wedged
 * page can never delay startup.
 */
export function startupCompleteScript(url: string, language: DesktopLanguage): string {
  return `${barRenderer(language)}
    (() => {
    if (location.href !== ${JSON.stringify(url)}) return;
    const state = (window.__startup ??= {
      index: 0, enteredAt: Date.now(), fraction: 0, shown: 0, progress: null
    });
    if (!state.completing) {
      state.completing = true;
      state.completeAt = Date.now();
    }
    startStartupLoop();
    renderStartup();
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame !== 'function') {
        (window.__startupResolve ??= []).push(resolve);
        return;
      }
      const poll = () => (window.__startupComplete ? resolve(true) : requestAnimationFrame(poll));
      requestAnimationFrame(poll);
    });
  })()`;
}

/** Page-side renderer, delivered inside each host-driven script payload. */
function barRenderer(language: DesktopLanguage): string {
  const labels = stageOrder.map((stage) => desktopText(startupStages[stage].label, language));
  const waitingTemplate = desktopTemplate('仍在等待：{{v0}}，已 {{v1}} 秒', language);
  return `function startStartupLoop() {
    if (window.__startupLoop || typeof requestAnimationFrame !== 'function') return;
    window.__startupLoop = true;
    const frame = () => {
      (window.__renderStartup ?? renderStartup)();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }
  window.startStartupLoop = startStartupLoop;
  function renderStartup() {
    const state = window.__startup ??= {
      index: 0, enteredAt: Date.now(), fraction: 0, shown: 0, progress: null
    };
    const stages = ${JSON.stringify(
      stageOrder.map((stage) => ({
        weight: startupStages[stage].weight,
        expectedMs: startupStages[stage].expectedMs
      }))
    )};
    const floors = ${JSON.stringify(stageFloors)};
    const stage = stages[state.index] ?? stages[stages.length - 1];
    const now = Date.now();
    const inStageMs = now - state.enteredAt;
    const eased = Math.min(
      ${STAGE_EASE_CAP},
      inStageMs / (stage.expectedMs * 1.5) * ${STAGE_EASE_CAP}
    );
    const real = state.progress
      ? Math.min(1, state.progress.current / state.progress.total)
      : 0;
    state.fraction = Math.max(state.fraction, eased, real);
    const last = state.index >= stages.length - 1;
    // The chase target may jump (stage floors, i/n frames, completion); the
    // shown percent follows it continuously and never regresses.
    let target = Math.min(
      last ? ${READY_CAP} : floors[state.index] + stage.weight,
      floors[state.index] + state.fraction * stage.weight
    );
    if (state.completing) target = 100;
    state.lastAt ??= now;
    const dt = Math.max(0, now - state.lastAt);
    state.lastAt = now;
    if (target > state.shown) {
      state.shown += (target - state.shown) * (1 - Math.exp(-dt / ${CHASE_TAU_MS}));
    }
    if (state.completing && state.shown >= 99.5) {
      state.shown = 100;
      window.__startupComplete = true;
    }
    const shown = state.shown;
    const painted = (window.__startupPainted ??= {});
    const percentText = Math.round(shown) + '%';
    if (painted.percent !== percentText) {
      painted.percent = percentText;
      const percentNode = document.getElementById('startup-percent');
      if (percentNode) percentNode.textContent = percentText;
    }
    const widthText = Math.min(100, shown).toFixed(4) + '%';
    if (painted.width !== widthText) {
      painted.width = widthText;
      const fill = document.getElementById('startup-bar-fill');
      if (fill) fill.style.width = widthText;
    }
    const activeLabel = (${JSON.stringify(labels)})[state.index] ?? '';
    const stageNode = document.getElementById('startup-stage');
    if (stageNode) stageNode.textContent = activeLabel;
    const detailNode = document.getElementById('startup-detail');
    if (detailNode) {
      if (state.progress) {
        detailNode.textContent =
          activeLabel + ' (' + state.progress.current + '/' + state.progress.total + ')';
        detailNode.hidden = false;
      } else detailNode.hidden = true;
    }
    const waitingNode = document.getElementById('startup-waiting');
    if (waitingNode) {
      const elapsed = window.__startupElapsed ?? 0;
      const timeout = window.__startupTimeoutMs ?? Infinity;
      if (elapsed >= Math.max(60000, timeout * 0.5)) {
        waitingNode.textContent = ${JSON.stringify(waitingTemplate)}
          .replace('{{v0}}', activeLabel)
          .replace('{{v1}}', String(Math.floor(elapsed / 1000)));
        waitingNode.hidden = false;
      } else waitingNode.hidden = true;
    }
    const status = document.getElementById('startup-status');
    if (status) status.textContent = activeLabel;
  }
  window.__renderStartup = renderStartup;`;
}

export function fatalPageUrl(
  code: string,
  message: string,
  language: DesktopLanguage,
  details: readonly string[] = []
): string {
  const text = (source: string) => escapeHtml(desktopText(source, language));
  const detailLines = details
    .map((line) => `<p class="failure-detail">${escapeHtml(line)}</p>`)
    .join('');
  return staticPageUrl(
    language,
    'KeeCo 启动失败',
    `<main class="failure" role="alert">
      <svg class="failure-symbol" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3v1"/></svg>
      <h1>${text('KeeCo 本地服务未能启动')}</h1>
      <p>${escapeHtml(message)}</p>
      ${detailLines}
      <p>${text('错误代码：')}<code>${escapeHtml(code)}</code></p>
      <p>${text('请退出后重试。若问题持续，请查看数据目录下的')} <code>logs/backend.log</code>.</p>
    </main>`
  );
}

function staticPageUrl(
  language: DesktopLanguage,
  title: string,
  content: string,
  pageVars = ''
): string {
  const html = `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(desktopText(title, language))}</title>
<style>
  ${pageVars}:root {
    color-scheme: light dark;
    --background: ${lightStartupBackground};
    --foreground: #1b2331;
    --secondary: #515d70;
    --track: #dce3ee;
    --accent: #3264d6;
    --code: #17499e;
    --error: #aa3935;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --background: ${darkStartupBackground};
      --foreground: #e6e8eb;
      --secondary: #aab1bd;
      --track: #293445;
      --accent: #90adf5;
      --code: #8ad4c8;
      --error: #f29b94;
    }
  }
  body {
    margin: 0;
    min-height: 100vh;
    background: var(--background);
    color: var(--foreground);
    font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  .keeco-startup {
    position: fixed;
    inset: 0;
    z-index: 40;
    display: grid;
    place-items: center;
    color: var(--foreground);
    background: var(--background);
  }
  .keeco-startup-mark {
    display: block;
    width: 48px;
    height: 48px;
    mask: var(--keeco-startup-logo) center / 140% no-repeat;
    background: currentColor;
    opacity: 0.4;
    forced-color-adjust: none;
  }
  .startup-progress {
    width: min(220px, 70vw);
    margin-top: 28px;
    text-align: center;
  }
  .startup-bar {
    height: 4px;
    border-radius: 999px;
    background: var(--track);
    overflow: hidden;
  }
  .startup-bar-fill {
    display: block;
    width: 0%;
    height: 100%;
    border-radius: inherit;
    background: var(--accent);
  }
  .startup-caption {
    display: flex;
    justify-content: center;
    gap: 10px;
    margin: 10px 0 0;
    font-size: 13px;
    color: var(--secondary);
    font-variant-numeric: tabular-nums;
  }
  #startup-detail, #startup-waiting {
    margin: 4px 0;
    font-size: 13px;
    color: var(--secondary);
    font-variant-numeric: tabular-nums;
  }
  #startup-waiting { color: var(--error); }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  @media (prefers-reduced-motion: no-preference) {
    .keeco-startup-mark { animation: keeco-startup-breathe 2.8s ease-in-out 0.8s infinite; }
    @keyframes keeco-startup-breathe {
      50% { opacity: 0.56; }
    }
  }
  .failure-symbol { width: 40px; height: 40px; margin-bottom: 20px; color: var(--error); }
  .failure p { color: var(--secondary); }
  .failure-detail { color: var(--foreground); }
  code { background: var(--track); padding: 2px 6px; border-radius: 4px; color: var(--code); }
</style>
</head>
<body>${content}</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

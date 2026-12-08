import { desktopTemplate, desktopText, type DesktopLanguage } from './localization.js';

export const lightStartupBackground = '#f7f8fa';
export const darkStartupBackground = '#0f1115';

/**
 * Ordered stage plan behind the central progress ring. Weights follow the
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
/** Eased fraction never exceeds this inside a stage; stage completion snaps to the full weight. */
const STAGE_EASE_CAP = 0.9;
/** Overall percent cap before the whole startup actually finishes. */
const READY_CAP = 99;
const RING_RADIUS = 44;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/** Localized stage label; reused by the timeout dialog for stuck-stage attribution. */
export function startupStageLabel(stage: DesktopStartupStage, language: DesktopLanguage): string {
  return desktopText(startupStages[stage].label, language);
}

export function startupPageUrl(language: DesktopLanguage, logo: string): string {
  const text = (source: string) => escapeHtml(desktopText(source, language));
  const first = startupStages.environment.label;
  return staticPageUrl(
    language,
    '正在启动 KeeCo',
    `<main class="startup">
      ${logo ? `<div class="startup-logo" aria-hidden="true" style="--logo: url(data:image/svg+xml;base64,${logo})"></div>` : ''}
      <h1>${text('正在启动 KeeCo')}</h1>
      <div class="ring" aria-hidden="true">
        <svg viewBox="0 0 100 100">
          <circle class="ring-track" cx="50" cy="50" r="${RING_RADIUS}"/>
          <circle class="ring-meter" id="startup-ring" cx="50" cy="50" r="${RING_RADIUS}"/>
        </svg>
        <span id="startup-percent">0%</span>
      </div>
      <p id="startup-stage">${text(first)}</p>
      <p id="startup-detail" hidden></p>
      <p id="startup-waiting" hidden></p>
      <p id="startup-status" class="visually-hidden" role="status">${text(first)}</p>
    </main>`
  );
}

/**
 * Advance the ring to a stage. The page keeps its own state object between
 * executeJavaScript calls (page CSP blocks inline scripts, so the host drives
 * every update and each payload carries the renderer). Completion of the
 * previous stage is snapped, never eased, and the shown percent is monotonic.
 */
export function startupStageScript(
  url: string,
  stage: DesktopStartupStage,
  language: DesktopLanguage,
  progress?: { current: number; total: number }
): string {
  const index = stageOrder.indexOf(stage);
  const payload = JSON.stringify({ index, progress: progress ?? null });
  return `${ringRenderer(language)}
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
    renderStartup();
  })()`;
}

/**
 * One animation tick. Eases the active stage toward its cap over
 * expectedMs * 1.5, applies real i/n progress when the backend supplies it,
 * and flips the waiting line on before the deadline. Never regresses.
 */
export function ringTickScript(
  url: string,
  elapsedMs: number,
  timeoutMs: number,
  language: DesktopLanguage
): string {
  return `${ringRenderer(language)}
    (() => {
    if (location.href !== ${JSON.stringify(url)}) return;
    window.__startupElapsed = ${JSON.stringify(elapsedMs)};
    window.__startupTimeoutMs = ${JSON.stringify(timeoutMs)};
    renderStartup();
  })()`;
}

/** Page-side renderer, delivered inside each host-driven script payload. */
function ringRenderer(language: DesktopLanguage): string {
  const labels = stageOrder.map((stage) => desktopText(startupStages[stage].label, language));
  const waitingTemplate = desktopTemplate('仍在等待：{{v0}}，已 {{v1}} 秒', language);
  return `function renderStartup() {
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
    const inStageMs = Date.now() - state.enteredAt;
    const eased = Math.min(
      ${STAGE_EASE_CAP},
      inStageMs / (stage.expectedMs * 1.5) * ${STAGE_EASE_CAP}
    );
    const real = state.progress
      ? Math.min(1, state.progress.current / state.progress.total)
      : 0;
    state.fraction = Math.max(state.fraction, eased, real);
    const last = state.index >= stages.length - 1;
    const percent = Math.min(
      last ? ${READY_CAP} : floors[state.index] + stage.weight,
      floors[state.index] + Math.round(state.fraction * stage.weight)
    );
    if (percent > state.shown) state.shown = percent;
    const shown = state.shown;
    const percentNode = document.getElementById('startup-percent');
    const ring = document.getElementById('startup-ring');
    if (percentNode) percentNode.textContent = shown + '%';
    if (ring) {
      const circumference = ${RING_CIRCUMFERENCE.toFixed(4)};
      const offset = circumference * (1 - shown / 100);
      ring.style.strokeDasharray = circumference.toFixed(4);
      ring.style.strokeDashoffset = offset.toFixed(4);
    }
    const labels = ${JSON.stringify(labels)};
    const activeLabel = labels[state.index] ?? '';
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
  }`;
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

function staticPageUrl(language: DesktopLanguage, title: string, content: string): string {
  const html = `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${escapeHtml(desktopText(title, language))}</title>
<style>
  :root {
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
    display: grid;
    place-items: center;
    background: var(--background);
    color: var(--foreground);
    font: 15px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  main { max-width: 520px; padding: 32px; }
  h1 { font-size: 20px; font-weight: 600; margin: 0; }
  .startup { width: min(240px, 75vw); text-align: center; }
  .startup-logo {
    width: 46px;
    height: 46px;
    margin: 0 auto 14px;
    mask: var(--logo) center / 140% no-repeat;
    background: var(--foreground);
    opacity: 0.62;
  }
  .ring {
    position: relative;
    width: 132px;
    margin: 18px auto 0;
  }
  .ring svg { display: block; width: 100%; height: auto; transform: rotate(-90deg); }
  .ring circle { fill: none; stroke-width: 6; }
  .ring-track { stroke: var(--track); }
  .ring-meter { stroke: var(--accent); stroke-linecap: round; }
  .ring span {
    position: absolute;
    inset: 0;
    display: grid;
    place-items: center;
    font-size: 22px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  #startup-stage { margin: 14px 0 0; font-weight: 600; }
  #startup-detail, #startup-waiting {
    margin: 4px 0 0;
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
    .startup-logo { animation: startup-logo-breathe 2.8s ease-in-out infinite; }
    @keyframes startup-logo-breathe {
      0%, 100% { opacity: 0.28; }
      50% { opacity: 0.78; }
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

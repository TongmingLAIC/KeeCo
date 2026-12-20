import { desktopText, type DesktopLanguage } from './localization.js';
import {
  startupReportFields,
  startupStageLabel,
  type StartupReport,
  type StartupStage,
  type StartupTimes
} from './startup-diagnostic.js';

export const lightStartupBackground = '#ffffff';
export const darkStartupBackground = '#0f1115';

export interface StartupAssets {
  logo: string;
  silk?: string;
  controls: string;
  recoveryStyles: string;
}

interface WorkspaceInfo {
  attempt: number;
  version: string;
  started: StartupTimes;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function icon(name: string): string {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><use href="#icon-${name}"></use></svg>`;
}

function shellHeader(art: StartupAssets, version: string, language: DesktopLanguage): string {
  return `<header class="windowbar"><div class="identity">
    ${art.logo ? `<img src="data:image/svg+xml;base64,${art.logo}" alt="KeeCo">` : '<strong>KeeCo</strong>'}
    <span class="workspace-name">${escapeHtml(desktopText('本机工作区', language))}</span>
  </div><span class="version" aria-label="${escapeHtml(desktopText('KeeCo 版本', language))}">v${escapeHtml(version)}</span></header>`;
}

const phases = ['environment', 'service', 'workspace'] as const;

export function startupProgress(
  stage: StartupStage,
  language: DesktopLanguage,
  started: StartupTimes
) {
  const index = stage === 'environment' ? 0 : stage === 'workspace' ? 2 : 1;
  const label = startupStageLabel(stage, language);
  const detail = stage === 'local-data' || stage === 'builtin-apps' ? label : '';
  const clock = new Intl.DateTimeFormat(language, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const times = phases.map((phase) =>
    started[phase] === undefined ? '' : clock.format(started[phase])
  );
  return { index, label, detail, times };
}

function progressPanel(
  stage: StartupStage,
  info: WorkspaceInfo,
  language: DesktopLanguage
): string {
  const t = (source: string) => escapeHtml(desktopText(source, language));
  const { index, detail, times } = startupProgress(stage, language, info.started);
  const status = {
    done: t('已完成'),
    pending: t('待开始'),
    working: t('进行中')
  };
  const labels = [t('检查启动环境'), t('本地服务'), t('打开工作区')];
  const steps = phases
    .map((_, i) => {
      const state = i < index ? 'done' : i > index ? 'pending' : 'working';
      return `<li data-state="${state}"${i === index ? ' aria-current="step"' : ''}>
      <div class="step"><strong>${labels[i]}</strong>
        <div class="step-meta"><span data-step-state>${status[state]}</span><small data-step-detail>${i === index ? escapeHtml(detail) : ''}</small></div></div>
      <time data-step-time>${escapeHtml(times[i] ?? '')}</time>
    </li>`;
    })
    .join('');
  return `<aside class="track" aria-labelledby="progress-title"><div class="track-flow">
    <header class="track-head"><h2 id="progress-title">${t('启动进度')}</h2>
      <span>${escapeHtml(desktopText('第 {{v0}} 次启动', language, { v0: info.attempt }))}</span></header>
    <ol data-startup-track data-done="${status.done}" data-working="${status.working}" data-pending="${status.pending}">${steps}</ol>
  </div></aside>`;
}

/** 线性长条的阶段配重与预期时长（对齐上游 StartupStage 五阶段，含 service）。 */
const BAR_STAGE_WEIGHTS = [30, 20, 20, 20, 10];
const BAR_STAGE_EXPECTED_MS = [12_000, 8_000, 15_000, 16_000, 4_000];
/** Eased fraction never exceeds this inside a stage. */
const BAR_STAGE_EASE_CAP = 0.9;
/** Shown percent chases its target with this time constant, so stage-boundary
 * jumps become fast continuous motion (线性平滑：shown 永不回退)。 */
const BAR_CHASE_TAU_MS = 120;

/** The splash 长条: weights/floors driving the smooth fill, as a page-side script. */
function startupBarScript(): string {
  const weights = JSON.stringify(BAR_STAGE_WEIGHTS);
  const expected = JSON.stringify(BAR_STAGE_EXPECTED_MS);
  const floors = JSON.stringify(
    BAR_STAGE_WEIGHTS.map((_, index) =>
      BAR_STAGE_WEIGHTS.slice(0, index).reduce((sum, weight) => sum + weight, 0)
    )
  );
  return `<script>(function () {
    if (window.__startupBarLoop || typeof requestAnimationFrame !== 'function') return;
    window.__startupBarLoop = true;
    var weights = ${weights};
    var expected = ${expected};
    var floors = ${floors};
    var shown = 0;
    var index = 0;
    var enteredAt = Date.now();
    var lastAt = 0;
    var lastSeen = -1;
    var done = false;
    function frame() {
      var seen = typeof window.__startupStageIndex === 'number' ? window.__startupStageIndex : 0;
      if (seen !== lastSeen) {
        if (seen > index) {
          index = seen;
          enteredAt = Date.now();
        }
        lastSeen = seen;
      }
      var stage = Math.min(index, weights.length - 1);
      var last = index >= weights.length - 1;
      var now = Date.now();
      var inStageMs = now - enteredAt;
      var eased = Math.min(${BAR_STAGE_EASE_CAP}, inStageMs / (expected[stage] * 1.5) * ${BAR_STAGE_EASE_CAP});
      var target = Math.min(
        last ? 92 : floors[stage] + weights[stage],
        floors[stage] + eased * weights[stage]
      );
      if (done) target = 100;
      lastAt || (lastAt = now);
      var dt = Math.max(0, now - lastAt);
      lastAt = now;
      if (target > shown) shown += (target - shown) * (1 - Math.exp(-dt / ${BAR_CHASE_TAU_MS}));
      shown = Math.max(shown, 0);
      var fill = document.getElementById('startup-bar-fill');
      if (fill) fill.style.width = Math.min(100, shown).toFixed(4) + '%';
      requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    // A follow-up navigation (workspace replacing the splash) ends the bar at full.
    window.addEventListener('pagehide', function () {
      done = true;
    });
  })();</script>`;
}

export function startupPageUrl(
  language: DesktopLanguage,
  art: StartupAssets,
  styles: string,
  retry?: WorkspaceInfo
): string {
  const t = (source: string) => escapeHtml(desktopText(source, language));
  if (!retry) {
    const label = t('正在启动 KeeCo');
    const silk = art.silk ? `--keeco-startup-silk: url(data:image/webp;base64,${art.silk});` : '';
    return staticPageUrl(
      language,
      'KeeCo',
      `<div class="keeco-startup" data-boot role="status" aria-label="${label}">${art.logo && styles ? '<span class="keeco-startup-mark" aria-hidden="true"></span>' : label}<div class="startup-bar" aria-hidden="true"><span class="startup-bar-fill" id="startup-bar-fill"></span></div></div>${startupBarScript()}`,
      `:root { --keeco-startup-logo: url(data:image/svg+xml;base64,${art.logo}); ${silk} }\n${styles}`
    );
  }
  return staticPageUrl(
    language,
    '正在重新打开工作区',
    `${art.controls}${shellHeader(art, retry.version, language)}
    <main class="workspace"><div class="workbench">
      <section class="decision"><div class="decision-inner">
        <span class="state-label working">${t('正在启动')}</span>
        <h1>${t('正在重新打开工作区')}</h1><p>${t('启动完成后会自动进入原来的工作区。')}</p>
        <span class="sr-only" role="status" data-startup-stage>${t('检查启动环境')}</span>
      </div></section>${progressPanel(retry.started.workspace !== undefined ? 'workspace' : retry.started.service !== undefined ? 'service' : 'environment', retry, language)}
    </div></main>`,
    art.recoveryStyles
  );
}

export function fatalPageUrl(
  report: StartupReport,
  language: DesktopLanguage,
  art: StartupAssets,
  hasConfig: boolean,
  logLines: number
): string {
  const t = (source: string) => escapeHtml(desktopText(source, language));
  const { diagnostic, attempt } = report;
  const repeated = attempt > 1;
  const buttons = {
    retry: ['重试启动', 'rotate-ccw', '', '重试未能开始，请再试一次。'],
    copy: [
      '复制诊断信息',
      'copy',
      '已复制，可以粘贴到问题反馈中。',
      '请选中下方的诊断信息，使用系统复制命令。'
    ],
    log: ['查看本次启动日志', 'file-text', '', '无法读取本次日志，请复制诊断信息。'],
    'copy-log': ['复制日志', 'copy', '已复制本次启动日志。', '请选中日志文字，使用系统复制命令。'],
    config: [
      '定位配置文件',
      'folder-open',
      '请在文件管理器中查看配置文件。',
      '配置文件已不可用，可以复制诊断信息。'
    ],
    install: [
      '获取安装包',
      'download',
      '正在打开 KeeCo 下载页面。',
      '无法打开下载页面，请检查默认浏览器。'
    ],
    search: [
      '查找相同问题',
      'search',
      '正在浏览器中查找相关问题。',
      '无法打开搜索页面，可以复制错误代码后再查找。'
    ],
    support: [
      '复制诊断并前往 GitHub 反馈',
      'arrow-up-right',
      '请将已复制的诊断信息粘贴到反馈表单的「实际结果与影响」中。',
      '无法打开反馈页面。请保留诊断信息，稍后再试。'
    ]
  } as const;
  const button = (action: keyof typeof buttons, group?: string) => {
    const [label, glyph, success, failure] = buttons[action];
    const count =
      action === 'log' ? escapeHtml(desktopText('共 {{v0}} 行', language, { v0: logLines })) : '';
    const content = group
      ? `<span>${t(group)}</span><strong>${t(label)}</strong><small>${count}</small>${icon('chevron-right')}`
      : `${icon(glyph)}<span>${t(label)}</span>`;
    return `<button type="button" class="${group ? 'action-row' : action === 'support' ? 'secondary' : 'primary'}" data-startup-action="${action}" data-success="${t(success)}" data-failure="${t(failure)}">${content}</button>`;
  };
  const configUnavailable = diagnostic.next === 'config' && !hasConfig;
  const unresolved =
    diagnostic.code === 'backend_exited' || diagnostic.code === 'desktop_start_failed';
  let instruction = escapeHtml(diagnostic.action);
  if (configUnavailable)
    instruction = t('未能定位配置文件。请复制诊断信息，交给配置这台设备的人检查。');
  if (repeated && unresolved)
    instruction = t('重试后仍未能打开工作区。可以查找相同问题，或复制诊断信息向维护者反馈。');
  const fields = startupReportFields(report, language)
    .map(
      ([label, value], index) =>
        `<div><dt>${escapeHtml(label)}</dt><dd>${index === 0 ? `<code>${escapeHtml(value)}</code>` : escapeHtml(value)}</dd></div>`
    )
    .join('');
  return staticPageUrl(
    language,
    'KeeCo 启动失败',
    `${art.controls}${shellHeader(art, report.version, language)}
    <main class="workspace" aria-labelledby="failure-title" data-startup-recovery>
      <div class="workbench">
        <section class="decision">
          <h1 id="failure-title" tabindex="-1">${t('KeeCo 启动未完成')}</h1>
          <p><strong>${escapeHtml(diagnostic.message)}</strong> · ${instruction}</p>
        </section>
        <div class="interruption">
          <span>${report.stage === 'service' ? t('本地服务') : escapeHtml(startupStageLabel(report.stage, language))}</span>
          <span data-step-state>${t('已中断')}</span>
        </div>
        ${button('copy', '诊断信息')}
        ${button('log', '本次启动')}
        ${diagnostic.next === 'config' && hasConfig ? button('config', '配置') : ''}
        ${button('search', '获取帮助')}
        ${diagnostic.next === 'install' ? button('install', '重新安装') : ''}
        <details>
          <summary>${icon('circle-question-mark')}<span>${t('诊断与帮助')}</span>${icon('chevron-right')}</summary>
          <dl>${fields}</dl>
          ${button('support')}
        </details>
        <div class="actions">
          <p class="feedback" role="status" aria-live="polite" aria-atomic="true"></p>
          ${button('retry')}
        </div>
      </div>
      <dialog aria-labelledby="log-title" aria-describedby="log-description">
        <header class="log-head"><span class="log-symbol">${icon('terminal')}</span>
          <div class="log-caption"><h2 id="log-title">${t('本次启动日志')}</h2>
            <p id="log-description">${escapeHtml(desktopText('第 {{v0}} 次启动 · {{v1}}', language, { v0: attempt, v1: startupStageLabel(report.stage, language) }))}</p></div>
          <form method="dialog"><button class="close" autofocus aria-label="${t('关闭')}" title="${t('关闭')} (Esc)">${art.controls ? icon('x') : t('关闭')}</button></form>
        </header>
        <div class="log-tools">
          <label class="log-search">${icon('search')}<input type="search" autocomplete="off" spellcheck="false" aria-label="${t('查找日志内容')}" placeholder="${t('查找日志内容')}"></label>
          <span class="matches" role="status" data-log-matches data-no-match="${t('未找到')}" hidden></span>
          <button class="move previous" type="button" data-log-move="-1" aria-label="${t('上一个匹配')}" disabled>${icon('chevron-right')}</button>
          <button class="move next" type="button" data-log-move="1" aria-label="${t('下一个匹配')}" disabled>${icon('chevron-right')}</button>
        </div>
        <p class="truncated" data-log-truncated hidden>${t('本次输出较长，仅保留最近 1 MiB 的日志。')}</p>
        <pre tabindex="0" aria-labelledby="log-title"></pre>
        <footer class="log-foot"><span>${t('日志仅在本机显示。')} · v${escapeHtml(report.version)}</span>
          <form method="dialog"><button class="secondary">${t('返回')}</button></form>${button('copy-log')}</footer>
        <p class="feedback" role="status" aria-live="polite"></p>
      </dialog>
    </main>`,
    art.recoveryStyles
  );
}

function staticPageUrl(
  language: DesktopLanguage,
  title: string,
  content: string,
  styles: string
): string {
  const html = `<!doctype html><html lang="${language}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <title>${escapeHtml(desktopText(title, language))}</title>
    <style>:root{color-scheme:light dark}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif}${styles}</style>
    </head><body>${content}</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

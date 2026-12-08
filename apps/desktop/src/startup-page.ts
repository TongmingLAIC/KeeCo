import { desktopText, type DesktopLanguage } from './localization.js';

export const lightStartupBackground = '#f7f8fa';
export const darkStartupBackground = '#0f1115';

export function startupPageUrl(language: DesktopLanguage, logo: string, styles: string): string {
  const label = escapeHtml(desktopText('正在启动 KeeCo', language));
  return staticPageUrl(
    language,
    'KeeCo',
    `<div class="keeco-startup" role="status" aria-label="${label}">
      ${logo && styles ? '<span class="keeco-startup-mark" aria-hidden="true"></span>' : label}
    </div>`,
    `:root { --keeco-startup-logo: url(data:image/svg+xml;base64,${logo}); }\n${styles}`
  );
}

export function fatalPageUrl(code: string, message: string, language: DesktopLanguage): string {
  const text = (source: string) => escapeHtml(desktopText(source, language));
  return staticPageUrl(
    language,
    'KeeCo 启动失败',
    `<main class="failure" role="alert">
      <svg class="failure-symbol" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v6m0 3v1"/></svg>
      <h1>${text('KeeCo 本地服务未能启动')}</h1>
      <p>${escapeHtml(message)}</p>
      <p>${text('错误代码：')}<code>${escapeHtml(code)}</code></p>
      <p>${text('请退出后重试。若问题持续，请查看数据目录下的')} <code>logs/backend.log</code>.</p>
    </main>`
  );
}

function staticPageUrl(
  language: DesktopLanguage,
  title: string,
  content: string,
  styles = ''
): string {
  const html = `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${escapeHtml(desktopText(title, language))}</title>
<style>
  :root {
    color-scheme: light dark;
    --background: ${lightStartupBackground};
    --foreground: #1b2331;
    --secondary: #515d70;
    --track: #dce3ee;
    --code: #17499e;
    --error: #aa3935;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --background: ${darkStartupBackground};
      --foreground: #e6e8eb;
      --secondary: #aab1bd;
      --track: #293445;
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
  .failure { max-width: 520px; padding: 32px; }
  h1 { font-size: 20px; font-weight: 600; margin: 0; }
  .failure-symbol { width: 40px; height: 40px; margin-bottom: 20px; color: var(--error); }
  .failure p { color: var(--secondary); }
  code { background: var(--track); padding: 2px 6px; border-radius: 4px; color: var(--code); }
  ${styles}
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

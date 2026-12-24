import { createHash } from 'node:crypto';

const style = `
  :root {
    color-scheme: light dark;
    --keeco-color-bg-fill: #f6f9fe;
    --keeco-color-bg-container: #fff;
    --keeco-color-border: #dfe8f6;
    --keeco-color-text-heading: #07132f;
    --keeco-color-text-secondary: #566989;
    --keeco-color-success: #00836b;
    --keeco-color-error: #c53648;
    --keeco-color-primary: #315edb;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --keeco-color-bg-fill: #101217;
      --keeco-color-bg-container: #1a1e26;
      --keeco-color-border: #343945;
      --keeco-color-text-heading: #f5f6f9;
      --keeco-color-text-secondary: #b3bac8;
      --keeco-color-success: #4dd5b7;
      --keeco-color-error: #ff909b;
      --keeco-color-primary: #4266dc;
    }
  }
  * { box-sizing: border-box }
  body {
    margin: 0; min-height: 100vh; min-height: 100dvh; padding: 24px 16px;
    display: grid; place-items: center; text-align: center;
    background: var(--keeco-color-bg-fill); color: var(--keeco-color-text-heading);
    font: 400 1rem/1.6 system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  main { width: min(100%, 28rem) }
  header {
    display: flex; justify-content: center; align-items: center; gap: 10px;
    margin-bottom: 24px; font-size: 1.25rem; letter-spacing: -.03em; font-weight: 700;
  }
  section {
    background: var(--keeco-color-bg-container); border: 1px solid var(--keeco-color-border);
    border-radius: 20px; padding: 40px clamp(20px, 6vw, 40px) 36px;
    box-shadow: 0 12px 36px #0f1f4d0a, 0 2px 6px #0f1f4d06;
  }
  .success { color: var(--keeco-color-success) }
  .error { color: var(--keeco-color-error) }
  .neutral, .cancelled { color: var(--keeco-color-text-secondary) }
  section svg {
    display: block; margin: 0 auto 20px; border-radius: 50%; padding: 14px;
    background: color-mix(in srgb, currentColor 10%, transparent);
  }
  h1 { margin: 0; font-size: 1.5rem; font-weight: 650; line-height: 1.4; letter-spacing: -.02em; text-wrap: balance }
  p {
    margin: 10px auto 0; font-size: .9375rem; line-height: 1.75; text-wrap: balance;
    color: var(--keeco-color-text-secondary);
  }
  button {
    margin-top: 28px; border: 0; border-radius: 10px; padding: 10px 24px;
    width: 100%; min-height: 44px; background: var(--keeco-color-primary);
    color: white; font: inherit; font-weight: 550; cursor: pointer;
  }
  button:hover { filter: brightness(.93) }
  button:focus-visible { outline: 3px solid var(--keeco-color-text-heading); outline-offset: 3px }
  #fallback { margin-top: 24px; font-size: .875rem }
`;
const script = `
  history.replaceState(null, '', location.pathname);
  const button = document.querySelector('button');
  button.hidden = false;
  button.addEventListener('click', () => {
    window.close();
    const fallback = document.getElementById('fallback');
    fallback.hidden = false;
    button.hidden = true;
  });
`;
const hash = (source: string) => createHash('sha256').update(source).digest('base64');
const csp = `default-src 'none'; style-src 'sha256-${hash(style)}'; script-src 'sha256-${hash(script)}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
const marks = {
  success: '<path d="M20 6 9 17l-5-5"/>',
  cancelled: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
  neutral: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  error: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4m0 4h.01"/>'
};
const escapeText = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function authorizationResultPage(tone: keyof typeof marks, title: string, detail: string) {
  const heading = escapeText(title);
  return {
    csp,
    html: `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${heading} · KeeCo</title>
  <style>${style}</style>
</head>
<body>
  <main>
    <header>
      <svg width="32" height="32" viewBox="0 0 512 512" aria-hidden="true">
        <rect width="512" height="512" rx="104" fill="#000"/>
        <path d="M105 53 C92 37 74 36 59 50 L33 73 C16 88 17 112 33 126 C48 139 67 138 82 125 L155 68 C173 54 194 56 207 68 C224 83 225 106 209 121 C195 135 176 133 163 120" fill="none" stroke="#fff" stroke-width="34" stroke-linecap="round" stroke-linejoin="round" transform="translate(75 124) scale(1.5)"/>
      </svg>
      KeeCo
    </header>
    <section aria-labelledby="result">
      <svg class="${tone}" aria-hidden="true" width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${marks[tone]}</svg>
      <h1 id="result">${heading}</h1>
      <p>${escapeText(detail)}</p>
      <button type="button" hidden>返回 KeeCo</button>
      <noscript><p>请关闭此标签页，切回 KeeCo 窗口。</p></noscript>
      <p role="status" id="fallback" hidden>请手动关闭此标签页，切回 KeeCo 窗口。</p>
    </section>
  </main>
  <script>${script}</script>
</body>
</html>`
  };
}

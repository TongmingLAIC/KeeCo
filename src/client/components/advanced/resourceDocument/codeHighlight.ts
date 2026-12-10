// Syntax highlighting for read-only code surfaces. Shiki loads one grammar per
// language id and every import stays dynamic so the grammar chunks never enter
// the first-screen bundle. Anything outside the map renders as plain text.

/** Files above this size keep plain text: highlighting them costs more than it reads. */
export const codeHighlightMaxChars = 1024 * 1024;

const aliases: Record<string, string> = {
  bash: 'shellscript',
  bat: 'bat',
  'c++': 'cpp',
  'c#': 'csharp',
  cc: 'cpp',
  cjs: 'javascript',
  cpp: 'cpp',
  css: 'css',
  cs: 'csharp',
  c: 'c',
  dart: 'dart',
  diff: 'diff',
  docker: 'dockerfile',
  ex: 'elixir',
  go: 'go',
  dockerfile: 'dockerfile',
  gql: 'graphql',
  graphql: 'graphql',
  hpp: 'cpp',
  h: 'c',
  htm: 'html',
  html: 'html',
  hs: 'haskell',
  ini: 'ini',
  java: 'java',
  js: 'javascript',
  json: 'json',
  jsonc: 'jsonc',
  jsx: 'jsx',
  kotlin: 'kotlin',
  kt: 'kotlin',
  less: 'less',
  lua: 'lua',
  makefile: 'makefile',
  markdown: 'markdown',
  md: 'markdown',
  mdx: 'mdx',
  php: 'php',
  powershell: 'powershell',
  ps1: 'powershell',
  py: 'python',
  rb: 'ruby',
  rs: 'rust',
  r: 'r',
  ruby: 'ruby',
  rust: 'rust',
  scala: 'scala',
  scss: 'scss',
  sh: 'shellscript',
  shell: 'shellscript',
  shellscript: 'shellscript',
  sql: 'sql',
  swift: 'swift',
  svelte: 'svelte',
  svg: 'xml',
  toml: 'toml',
  ts: 'typescript',
  tsx: 'tsx',
  typescript: 'typescript',
  vue: 'vue',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  zsh: 'shellscript'
};

/** Resolves a filename or a loose code-fence id to a Shiki language id, or null. */
export function shikiLanguageFromName(name: string): string | null {
  const lower = name.toLowerCase();
  return aliases[lower] ?? aliases[lower.split('.').pop() ?? ''] ?? null;
}

type ShikiModule = typeof import('shiki');
type Highlighter = Awaited<ReturnType<ShikiModule['createHighlighter']>>;

let highlighterPromise: Promise<Highlighter> | undefined;
const loadedLanguages = new Set<string>();

function loadHighlighter(): Promise<Highlighter> {
  highlighterPromise ??= import('shiki')
    .then((shiki) =>
      shiki.createHighlighter({
        // Black-and-white palettes; the app theme picks between the two sets of
        // CSS variables emitted with defaultColor: false.
        themes: ['vitesse-light', 'vitesse-dark'],
        langs: [],
        engine: shiki.createJavaScriptRegexEngine({ forgiving: true })
      })
    )
    .catch((error: unknown) => {
      // A failed engine load must not poison every later file preview.
      highlighterPromise = undefined;
      throw error;
    });
  return highlighterPromise;
}

/** Returns highlighted HTML, or null when the source must stay plain text. */
export async function highlightCodeSource(code: string, language: string): Promise<string | null> {
  if (!language || code.length > codeHighlightMaxChars) return null;
  try {
    const highlighter = await loadHighlighter();
    if (!loadedLanguages.has(language)) {
      await highlighter.loadLanguage(language as Parameters<Highlighter['loadLanguage']>[0]);
      loadedLanguages.add(language);
    }
    return highlighter.codeToHtml(code, {
      lang: language,
      themes: { light: 'vitesse-light', dark: 'vitesse-dark' },
      defaultColor: false
    });
  } catch {
    // An unknown language or an unparseable grammar keeps the plain text visible.
    return null;
  }
}

/** Extracts the <code> children Shiki emits inside its own <pre> wrapper. */
export function shikiCodeFragment(html: string): string {
  const start = html.indexOf('<code>');
  const end = html.lastIndexOf('</code>');
  return start >= 0 && end > start ? html.slice(start + 6, end) : html;
}

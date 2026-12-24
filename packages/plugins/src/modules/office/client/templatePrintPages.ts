const thumbnails = import.meta.glob<string>('./assets/template-thumbnails/*.{jpg,webp}', {
  eager: true,
  query: '?url',
  import: 'default'
});

/** A catalog revision can outlive the bundled file from which its thumbnail was rendered. */
export function templatePrintPages(builtinKey?: string, digest?: string): string[] {
  const file = /^builtin\.office\.template\.([a-z0-9-]+\.(?:docx|xlsx|pptx))$/.exec(
    builtinKey ?? ''
  )?.[1];
  const hash = /^sha256:([a-f0-9]{64})$/.exec(digest ?? '')?.[1];
  if (!file || !hash) return [];
  const extension = file.endsWith('.pptx') ? 'jpg' : 'webp';
  const base = `./assets/template-thumbnails/${file}.${hash}`;
  const pages: string[] = [];
  let url = thumbnails[`${base}.${extension}`];
  while (url) {
    pages.push(url);
    url = thumbnails[`${base}.page-${pages.length + 1}.${extension}`];
  }
  return pages;
}

import { isUtf8 } from 'node:buffer';

const pdf = (header: string) => header.startsWith('%PDF-');
const office = (header: string) =>
  header.startsWith('PK\x03\x04') || header.startsWith('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1');
const raster = new Map([
  ['jpeg', /^\xff\xd8\xff/],
  ['png', /^\x89PNG\r\n/],
  ['gif', /^GIF8[79]a/],
  ['webp', /^RIFF....WEBP/s],
  ['avif', /^....ftypavi[fs]/s],
  ['bmp', /^BM/]
]);

export function localPreviewFormat(path: string) {
  const extension = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase();
  if (!extension) return;
  if (extension === 'pdf') return { matches: pdf };
  if (/^(?:doc|xls|ppt)x?$/.test(extension)) return { matches: office };
  const format = extension === 'jpg' ? 'jpeg' : extension;
  const header = raster.get(format);
  if (header)
    return { matches: (prefix: string) => header.test(prefix), mediaType: 'image/' + format };
}

export function isLocalText(bytes: Buffer, path = '') {
  // A PDF can be entirely ASCII. Editing it as text would invalidate its byte offsets.
  return (
    !(/\.pdf$/i.test(path) && pdf(bytes.toString('latin1', 0, 5))) &&
    !bytes.includes(0) &&
    isUtf8(bytes)
  );
}

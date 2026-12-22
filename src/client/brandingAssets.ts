import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// HTML and React must use the same URL, including its cache version. Derive
// the version from the bytes so replacing the icon changes it on the next build.
const faviconDigest = createHash('sha256')
  .update(readFileSync(new URL('../../public/favicon.ico', import.meta.url)))
  .digest('hex')
  .slice(0, 12);

export const defaultFaviconUrl = `/favicon.ico?v=${faviconDigest}`;
export const brandingAssetDefines = {
  'import.meta.env.VITE_DEFAULT_FAVICON_URL': JSON.stringify(defaultFaviconUrl)
};

export function startupStyles(): string {
  const styles = readFileSync(new URL('../../public/keeco-startup.css', import.meta.url), 'utf8');
  const logo = readFileSync(new URL('../../public/logo.svg', import.meta.url), 'base64');
  const brush = readFileSync(new URL('../../public/startup/brush.svg', import.meta.url), 'base64');
  return `:root {
    --keeco-startup-logo: url(data:image/svg+xml;base64,${logo});
    --keeco-startup-brush: url(data:image/svg+xml;base64,${brush});
    --keeco-startup-silk: url("/startup/silk.webp");
  }\n${styles}`;
}

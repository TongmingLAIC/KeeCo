import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const RELEASE_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,160}$/;

/**
 * Read the release identifier from a checkout or unpacked build directory.
 * Source checkouts do not carry a committed release-manifest.json, so ENOENT
 * falls back to KEECO_RELEASE (when non-empty) or `fallback`. A present but
 * unreadable or malformed receipt always throws rather than masking damage;
 * an explicit KEECO_RELEASE overrides a valid stale local receipt.
 */
export function readCheckoutRelease({
  cwd = process.cwd(),
  env = process.env,
  fallback = null
} = {}) {
  const rawOverride = typeof env.KEECO_RELEASE === 'string' ? env.KEECO_RELEASE.trim() : '';
  const override = rawOverride ? rawOverride : null;
  if (override !== null && !RELEASE_ID_PATTERN.test(override)) {
    throw new Error('Invalid KEECO_RELEASE: expected a valid release identifier');
  }
  let raw;
  try {
    raw = readFileSync(resolve(cwd, 'release-manifest.json'), 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return override ?? fallback;
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error('Invalid release-manifest.json: failed to parse JSON', { cause: error });
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof parsed.release !== 'string' ||
    !RELEASE_ID_PATTERN.test(parsed.release)
  ) {
    throw new Error('Invalid release-manifest.json: expected a valid release identifier');
  }
  return override ?? parsed.release;
}

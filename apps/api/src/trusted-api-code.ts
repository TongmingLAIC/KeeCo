import { fileURLToPath } from 'node:url';
import type { CompositionEntry, TrustedPublishedCode } from '@keeco/plugins';
import { firstPartyClosure, firstPartyCode } from '@keeco/plugins';

const root = fileURLToPath(new URL('../../../', import.meta.url));

/** Code-only proof for the exact modules this API Loader profile can mount. */
export async function trustedApiCodesFor(
  entries: readonly CompositionEntry[]
): Promise<readonly TrustedPublishedCode[]> {
  const names = [...new Set(entries.filter((entry) => !entry.disabled).map((entry) => entry.name))];
  const modules: TrustedPublishedCode[] = [];
  for (const name of names) {
    // The archive format and digest derivation live in @keeco/plugins so the
    // CLI Worker derives byte-identical digests for the same pins (B01: one
    // implementation, two roles — never drifting copies).
    const code = await firstPartyCode(root, name);
    modules.push({
      name,
      version: code.version,
      digest: code.digest,
      readCode: async function* () {
        yield code.bytes;
      }
    });
  }
  return modules;
}

/**
 * R07.4: the staged artifact set is the FULL first-party closure — every
 * enabled entry's package plus each pinned package's transitive `@keeco/*`
 * dependencies, discovered from the byte archives themselves. Publishing the
 * closure is what lets a later Worker restore this release entirely from
 * retained bytes: no first-party edge of the mounted code ever has to resolve
 * against whatever deployment happens to be running then.
 */
export async function trustedApiClosureFor(
  entries: readonly CompositionEntry[]
): Promise<readonly TrustedPublishedCode[]> {
  const names = [...new Set(entries.filter((entry) => !entry.disabled).map((entry) => entry.name))];
  const closure = await firstPartyClosure(root, names);
  return closure.map((code) => ({
    name: code.name,
    version: code.version,
    digest: code.digest,
    readCode: async function* () {
      yield code.bytes;
    }
  }));
}

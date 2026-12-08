// Upstream lock guard for the two upstream plugins (织语 appweave / 拓镜 klein).
//
// Web operations Phase 1 keeps every change in the host layer. This check makes
// accidental edits to the plugin side fail fast:
//   1. both upstream.lock.json files must match their pinned sha256 digests, and
//   2. every digest the appweave lock records for sealed vendor content must
//      still match the files on disk.
// An intentional upstream refresh updates the pins in this file in the same
// commit, so the change stays reviewable.
//
//   node scripts/check-upstream-locks.mjs

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import process from 'node:process';

const appweaveModule = 'packages/plugins/src/modules/appweave';
const kleinModule = 'packages/plugins/src/modules/klein';

/** Pinned digests of the two lock files themselves. */
export const pinnedLockDigests = {
  [`${appweaveModule}/upstream.lock.json`]:
    '3b06b2f8daf836d3077db1ea0bbaea403e73a46057af2defec65840e7e1ec927',
  [`${kleinModule}/compiler/upstream.lock.json`]:
    '61dd3db1468ac96cb7f1a42a0184812b4ce28d27172a4b88f4c5b56ff0c7ae4c'
};

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** Every failure is one actionable line; an empty list means the seals hold. */
export function checkUpstreamLocks(root, pins = pinnedLockDigests) {
  const failures = [];
  for (const [relative, digest] of Object.entries(pins)) {
    const file = join(root, relative);
    if (!existsSync(file)) {
      failures.push(`${relative}: lock file is missing`);
      continue;
    }
    const actual = sha256(file);
    if (actual !== digest)
      failures.push(
        `${relative}: lock digest changed (expected ${digest}, got ${actual}). ` +
          'Refresh the pin in scripts/check-upstream-locks.mjs only for a reviewed upstream update.'
      );
  }

  // The appweave lock seals its vendor archive and patch set; assert what it records.
  const appweaveLockFile = join(root, appweaveModule, 'upstream.lock.json');
  if (existsSync(appweaveLockFile)) {
    let lock;
    try {
      lock = JSON.parse(readFileSync(appweaveLockFile, 'utf8'));
    } catch {
      failures.push(`${appweaveModule}/upstream.lock.json: not valid JSON`);
      lock = undefined;
    }
    if (lock?.archive) {
      const archive = join(root, 'vendor', lock.archive.file ?? '');
      if (!existsSync(archive)) {
        failures.push(`vendor/${lock.archive.file}: sealed archive is missing`);
      } else {
        const actual = sha256(archive);
        if (actual !== lock.archive.sha256)
          failures.push(
            `vendor/${lock.archive.file}: vendor content diverged from the lock ` +
              `(expected ${lock.archive.sha256}, got ${actual})`
          );
      }
    }
    for (const patch of lock?.patches ?? []) {
      if (!existsSync(join(root, appweaveModule, patch)))
        failures.push(`${appweaveModule}/${patch}: locked patch file is missing`);
    }
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const failures = checkUpstreamLocks(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
  if (failures.length) {
    console.error('upstream lock check failed:');
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log('upstream locks verified: appweave, klein');
}

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const archiveChecksums = JSON.parse(
  readFileSync(new URL('./public-archive-checksums.json', import.meta.url), 'utf8')
);
const testKey = 'apps/mobile/android/app/src/androidTest/res/raw/keeco_test_tls_key.pem';
const privateFile =
  /(?:^|\/)(?:\.local|\.workbuddy|\.worktree|\.env(?:\.[^/]*)?)(?:\/|$)|(?:\.local\.ya?ml|\.p12|\.pfx|\.jks|\.keystore|\.mobileprovision|\.har|\.sqlite3?|\.key)$/i;
const privateDirectory =
  /^(?:docs\/(?:reviews|verification|handoffs|releases|marketing|research|atlas|sucai)\/|scripts\/maintenance\/\d{4}-\d\d-|ai4s_code\/agentkit\/llm\.json$)/;
const archiveExtension = /\.(?:zip|gz|tgz|tar|bz2|xz|7z|rar|jar|aar|docx|xlsx|pptx|pdf)$/i;
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{32}/;
// Configuration examples can reference an environment or secret manager. A literal
// token under a credential key needs review even if the provider has no known prefix.
const credentialLiteral =
  /(?:^|[,{])\s*["']?(?:api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token)["']?\s*:\s*["']?[A-Za-z0-9._+/-]{16,}(?=["'\s,}#]|$)/im;
// Vite serves and copies the whole public directory, including Git-ignored files.
const invalid = git('ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', 'public')
  .split('\0')
  .filter(Boolean);
const files = new Set(git('ls-files', '-coz', '--exclude-standard').split('\0').filter(Boolean));
for (const file of files) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) continue;
  if (stat.isSymbolicLink()) {
    const skill = /^\.claude\/skills\/([a-z0-9-]+)$/.exec(file)?.[1];
    const target = `.agents/skills/${skill}`;
    // The canonical skill is scanned separately; do not follow aliases to other sources.
    if (
      skill &&
      readlinkSync(file) === `../../${target}` &&
      files.has(`${target}/SKILL.md`) &&
      lstatSync(`${target}/SKILL.md`, { throwIfNoEntry: false })?.isFile() &&
      realpathSync(target) === resolve(target)
    )
      continue;
  }
  if (!stat.isFile() || privateFile.test(file) || privateDirectory.test(file)) {
    invalid.push(file);
    continue;
  }
  const bytes = readFileSync(file);
  const archive =
    archiveExtension.test(file) ||
    (bytes.length >= 4 && (bytes.readUInt32BE() === 0x504b0304 || bytes.readUInt16BE() === 0x1f8b));
  if (archive && createHash('sha256').update(bytes).digest('hex') !== archiveChecksums[file]) {
    invalid.push(file);
    continue;
  }
  const approvedTestKey =
    file === testKey &&
    createHash('sha256').update(bytes).digest('hex') ===
      'd092e4e8684bd955587e5fe69c4d34e50087e194618c37e81b467fdef52304b3';
  if (bytes.subarray(0, 2048).includes(0)) continue;
  const content = bytes.toString('utf8');
  if (
    (!approvedTestKey && privateKey.test(content)) ||
    (/\.(?:jsonc?|ya?ml)$/i.test(file) && credentialLiteral.test(content))
  )
    invalid.push(file);
}
if (invalid.length) {
  console.error(
    'Review the following paths before including them in public source:\n' + invalid.join('\n')
  );
  process.exitCode = 1;
}

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { dirname, extname, posix } from 'node:path';

const staged = process.argv.includes('--staged');
const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const marker =
  '# Internal environment records remain local; public examples and source stay tracked.';
const ignore = staged ? git(['show', ':.gitignore']) : readFileSync('.gitignore', 'utf8');
if (!ignore.includes(marker)) throw new Error('Missing documentation boundary rules in .gitignore');
const privatePaths = ignore
  .slice(ignore.indexOf(marker) + marker.length)
  .split('\n')
  .filter((line) => line.startsWith('/'))
  .map((line) => line.slice(1));
const documentExtensions = new Set(['.md', '.mdx', '.rst', '.txt', '.html']);
const rules = [
  [
    'personal-absolute-path',
    /(?:^|[\s("'`])\/(?:Users|home)\/(?!user(?:\/|\b)|example(?:\/|\b)|node(?:\/|\b)|runner(?:\/|\b)|keeco(?:\/|\b)|<|\$)[\w.-]+\//m
  ],
  [
    'private-network-address',
    /(?<![\w.])(?:10\.(?:\d{1,3}\.){2}\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?![\w.])/
  ],
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/],
  [
    'environment-url',
    /https?:\/\/(?:dev|test|testplatform|staging|production|prod)\.(?![^\s/]*\bexample\.(?:com|org|net)\b|[^\s/]*\.test\b)[a-z0-9.-]+/i
  ],
  ['internal-domain', /https?:\/\/[^\s/]+\.(?:internal|local)(?=[:/\s"'`]|$)/i],
  [
    'url-credential',
    /[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:<>]+:[^\s/@<>]+@(?![^\s/]*\bexample\.(?:com|org|net)\b|localhost\b|127\.0\.0\.1\b)[^\s/]+/i
  ]
];
const violations = [];
const entries = git(['ls-files', '--stage', '-z']).split('\0').filter(Boolean);
if (!staged) {
  for (const file of git(['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter(Boolean)) {
    const mode = lstatSync(file).isSymbolicLink() ? '120000' : '100644';
    entries.push(`${mode} ${'0'.repeat(40)} 0\t${file}`);
  }
}
const modes = new Map(
  entries.map((entry) => [entry.slice(entry.indexOf('\t') + 1), entry.slice(0, 6)])
);
if (!staged) {
  for (const file of git(['ls-files', '--deleted', '-z']).split('\0')) modes.delete(file);
}
const isPrivate = (file) =>
  privatePaths.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p));
let checked = 0;
for (const entry of entries) {
  const match = /^(\d+) [a-f0-9]+ (\d)\t([\s\S]+)$/.exec(entry);
  if (!match) throw new Error('Cannot parse Git index entry');
  const [, mode, stage, file] = match;
  if (stage !== '0') throw new Error('Resolve index conflicts before checking documentation');
  if (isPrivate(file)) {
    violations.push(`${file}: local-only-path`);
    continue;
  }
  if (!documentExtensions.has(extname(file).toLowerCase())) continue;
  checked++;
  let body;
  let source = file;
  if (mode === '120000') {
    const visited = new Set();
    let valid = true;
    while (modes.get(source) === '120000') {
      if (visited.has(source)) {
        valid = false;
        break;
      }
      visited.add(source);
      const target = staged ? git(['show', `:${source}`]) : readlinkSync(source);
      source = posix.normalize(posix.join(dirname(source), target));
      if (target.startsWith('/') || !modes.has(source) || isPrivate(source)) {
        valid = false;
        break;
      }
    }
    if (!valid) {
      violations.push(`${file}: document-symlink-outside-public-source`);
      continue;
    }
  }
  if (staged) body = git(['show', `:${source}`]);
  else {
    let stat;
    try {
      stat = lstatSync(source);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (!stat.isFile()) {
      violations.push(`${file}: document-not-regular-file`);
      continue;
    }
    body = readFileSync(source, 'utf8');
  }
  for (const [name, pattern] of rules) {
    const found = pattern.exec(body);
    if (found) {
      const line = body.slice(0, found.index).split('\n').length;
      // Never print the matched value: reports must not duplicate private material.
      violations.push(`${file}:${line}: ${name}`);
    }
  }
  if (file.startsWith('docs/') && extname(file) === '.md') {
    // Links in the verbatim upstream notice resolve in the upstream repository.
    const projectText =
      file === 'docs/runtime/THIRD-PARTY-NOTICES.md'
        ? body.split('\n# Third-Party Notices\n', 1)[0]
        : body;
    const prose = projectText.replace(/```[\s\S]*?```/g, '');
    for (const link of prose.matchAll(/\]\(([^)]+)\)/g)) {
      const href = link[1].split('#')[0].replace(/^<|>$/g, '');
      if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('/')) continue;
      const target = posix.join(dirname(file), href).replace(/\/$/, '');
      const publicTarget =
        modes.has(target) || [...modes.keys()].some((name) => name.startsWith(`${target}/`));
      if (!publicTarget || isPrivate(target))
        violations.push(`${file}: unresolved-public-design-link (${href})`);
    }
  }
}
if (violations.length) {
  console.error(violations.join('\n'));
  process.exitCode = 1;
} else
  console.log(
    `Documentation boundaries passed (${checked} documents; ${staged ? 'index' : 'worktree'}).`
  );

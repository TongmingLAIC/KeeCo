import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';

const checker = resolve('scripts/check-public-source.mjs');
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('rejects tracked local data, disguised archives and private-key bodies without printing them', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'public-source-'));
  roots.push(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'README.md'), 'Public installation guide');
  const check = () => spawnSync(process.execPath, [checker], { cwd, encoding: 'utf8' });
  expect(check().status).toBe(0);
  mkdirSync(join(cwd, '.local'));
  writeFileSync(join(cwd, '.local/session'), 'private fixture');
  writeFileSync(join(cwd, '.gitignore'), '.local/');
  execFileSync('git', ['add', '-f', '.local/session'], { cwd });
  writeFileSync(join(cwd, 'notes.dat'), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  const body = 'a'.repeat(48);
  writeFileSync(join(cwd, 'config.txt'), ['-----BEGIN PRIVATE KEY-----', body].join('\n'));
  writeFileSync(join(cwd, 'renamed-provider.json'), JSON.stringify({ api_key: body }));
  writeFileSync(join(cwd, 'provider.yaml'), 'clientSecret: ' + body);
  writeFileSync(join(cwd, 'env-example.yaml'), 'clientSecret: ${PROVIDER_CLIENT_SECRET}');
  const result = check();
  expect(result.status).toBe(1);
  for (const file of [
    '.local/session',
    'notes.dat',
    'config.txt',
    'renamed-provider.json',
    'provider.yaml'
  ])
    expect(result.stderr).toContain(file);
  expect(result.stderr).not.toContain(body);
  expect(result.stderr).not.toContain('env-example.yaml');
});

it('allows a matching skill alias only when its canonical source is checked', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'public-source-'));
  roots.push(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  const target = '.agents/skills/example';
  const alias = '.claude/skills/example';
  mkdirSync(join(cwd, target), { recursive: true });
  mkdirSync(join(cwd, '.claude/skills'), { recursive: true });
  writeFileSync(join(cwd, target, 'SKILL.md'), 'Public skill');
  symlinkSync('../../' + target, join(cwd, alias), 'dir');
  const check = () => spawnSync(process.execPath, [checker], { cwd, encoding: 'utf8' });
  expect(check().status).toBe(0);
  writeFileSync(join(cwd, '.gitignore'), '.agents/');
  expect(check().stderr).toContain(alias);
  rmSync(join(cwd, '.gitignore'));
  const unsafe = '.claude/skills/outside';
  symlinkSync(tmpdir(), join(cwd, unsafe), 'dir');
  expect(check().stderr).toContain(unsafe);
});

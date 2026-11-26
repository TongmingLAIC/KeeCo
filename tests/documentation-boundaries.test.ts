import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const checker = resolve('scripts/check-documentation-boundaries.mjs');
const roots: string[] = [];
function repository() {
  const root = mkdtempSync(join(tmpdir(), 'keeco-doc-boundary-'));
  roots.push(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  git('init', '-q');
  write(
    '.gitignore',
    '# Internal environment records remain local; public examples and source stay tracked.\n/docs/reviews/\n/.local/\n'
  );
  git('add', '.gitignore');
  const check = (...args: string[]) =>
    spawnSync(process.execPath, [checker, ...args], { cwd: root, encoding: 'utf8' });
  return { root, git, write, check };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('public documentation boundary', () => {
  it('requires design links to resolve to public sources, including archive moves', () => {
    const repo = repository();
    repo.write('docs/plans/README.md', '[Design](../archive/plans/design.md)');
    expect(repo.check().stderr).toContain('unresolved-public-design-link');
    repo.write('docs/archive/plans/design.md', '# Historical design');
    expect(repo.check().status).toBe(0);
    repo.write('docs/plans/README.md', '[Evidence](../reviews/private.md)');
    repo.write('docs/reviews/private.md', '# Private evidence');
    expect(repo.check().stderr).toContain('unresolved-public-design-link');
  });
  it('checks new public documents before staging while ignoring private local records', () => {
    const repo = repository();
    repo.write('.local/private.md', 'http://10.23.45.67/service');
    expect(repo.check().status).toBe(0);
    repo.write('SECURITY.md', 'http://10.23.45.67/service');
    expect(repo.check().stderr).toContain('SECURITY.md:1: private-network-address');
    expect(repo.check('--staged').status).toBe(0);
  });
  it('resolves runtime guide links against the selected worktree or index', () => {
    const repo = repository();
    repo.write(
      'docs/runtime/session.md',
      '[Source](../../src/)\n[Admission](../../src/admission.ts)'
    );
    repo.write('src/admission.ts', 'export {};');
    repo.git('add', 'docs/runtime/session.md', 'src/admission.ts');
    expect(repo.check().status).toBe(0);
    rmSync(join(repo.root, 'src/admission.ts'));
    expect(repo.check().stderr).toContain('docs/runtime/session.md: unresolved-public-design-link');
    expect(repo.check('--staged').status).toBe(0);
  });
  it('checks document symlink content and rejects links into private directories', () => {
    const repo = repository();
    repo.write('payload.json', 'http://10.23.45.67/service');
    symlinkSync('payload.json', join(repo.root, 'README.md'));
    repo.git('add', 'payload.json', 'README.md');
    expect(repo.check().stderr).toContain('private-network-address');
    expect(repo.check('--staged').stderr).toContain('private-network-address');
    rmSync(join(repo.root, 'README.md'));
    repo.write('.local/private.md', 'internal');
    symlinkSync('.local/private.md', join(repo.root, 'README.md'));
    repo.git('add', 'README.md');
    expect(repo.check().stderr).toContain('document-symlink-outside-public-source');
  });
  it('retains generic installation examples and documentation addresses', () => {
    const repo = repository();
    repo.write(
      'README.md',
      'Use https://test.example.com and http://127.0.0.1:4310.\nExample proxy: 192.0.2.8; path /Users/example/project/.\n'
    );
    repo.git('add', 'README.md');
    expect(repo.check().status).toBe(0);
    expect(repo.check('--staged').status).toBe(0);
  });
  it('rejects forced addition of local records regardless of file extension', () => {
    const repo = repository();
    repo.write('docs/reviews/screenshot.png', 'private image');
    repo.git('add', '-f', 'docs/reviews/screenshot.png');
    const result = repo.check();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('local-only-path');
  });
  it('reports locations without echoing private values', () => {
    const repo = repository();
    repo.write(
      'README.md',
      'Internal\n/Users/private-operator/work/\nhttp://10.23.45.67/api\nhttps://prod.private-company.invalid/\npostgres://operator:secret-value@database.invalid/store\n'
    );
    repo.git('add', 'README.md');
    const result = repo.check();
    expect(result.status).toBe(1);
    for (const rule of [
      'personal-absolute-path',
      'private-network-address',
      'environment-url',
      'url-credential'
    ])
      expect(result.stderr).toContain(rule);
    expect(result.stderr).not.toMatch(/private-operator|10\.23|secret-value|private-company/);
  });
  it('can check staged content even when the working copy has been cleaned', () => {
    const repo = repository();
    repo.write('README.md', 'http://192.168.50.4/service');
    repo.git('add', 'README.md');
    repo.write('README.md', 'https://service.example.com/');
    expect(repo.check().status).toBe(0);
    expect(repo.check('--staged').status).toBe(1);
  });
});

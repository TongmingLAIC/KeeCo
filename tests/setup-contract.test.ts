import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { configSchema, configurationDeprecations } from '../packages/config/src/index.js';
import YAML from 'yaml';
import { summarizeDesktopConfig } from '../apps/desktop/src/config-bootstrap.js';

const roots: string[] = [];
const configure = [resolve('scripts/setup.mjs'), '--config-only'];
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'keeco-setup-contract-'));
  roots.push(root, join(root, '..', '.' + basename(root) + '-keeco-host'));
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('prepares an isolated desktop config with no remote database or secrets and preserves edits', () => {
  const root = workspace();
  const browserCache = join(root, 'unavailable-browser-cache');
  writeFileSync(browserCache, '');
  execFileSync(process.execPath, configure, {
    cwd: root,
    env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: browserCache }
  });
  const local = join(root, 'config/local.yaml');
  const hostConfig = join(root, '..', '.' + basename(root) + '-keeco-host', 'config.yaml');
  expect(realpathSync(local)).toBe(realpathSync(hostConfig));
  const config = configSchema.parse(YAML.parse(readFileSync(local, 'utf8')));
  expect(realpathSync(config.personal!.dataRoot!)).toBe(
    realpathSync(join(root, '..', '.' + basename(root) + '-keeco-host'))
  );
  expect(config.database).toBeNull();
  expect(summarizeDesktopConfig(readFileSync(local, 'utf8')).localOrigin).toBe(
    'http://127.0.0.1:9900'
  );
  expect(config.dev.ui?.upstream).toBe('http://127.0.0.1:9901');
  expect(configurationDeprecations(config)).toEqual([]);
  expect(config.secrets).toBeNull();
  expect(config.models).toBeNull();
  writeFileSync(hostConfig, '# retained owner configuration\n');
  execFileSync(process.execPath, configure, { cwd: root });
  expect(readFileSync(local, 'utf8')).toBe('# retained owner configuration\n');
});

it('offers an external self-development profile without replacing the current identity', () => {
  const root = workspace();
  mkdirSync(join(root, 'config'));
  const local = join(root, 'config/local.yaml');
  writeFileSync(local, '# existing profile');
  const result = execFileSync(process.execPath, [...configure, '--self-development'], {
    cwd: root,
    encoding: 'utf8'
  });
  const external = join(root, '..', '.' + basename(root) + '-keeco-host', 'config.yaml');
  expect(result).toContain('npm run dev -- --self-development');
  expect(configSchema.parse(YAML.parse(readFileSync(external, 'utf8'))).personal?.dataRoot).toBe(
    realpathSync(join(external, '..'))
  );
  expect(readFileSync(local, 'utf8')).toBe('# existing profile');
});

it('preserves existing broken symlinks instead of replacing a user config', () => {
  const root = workspace();
  mkdirSync(join(root, 'config'));
  symlinkSync('unavailable.yaml', join(root, 'config/local.yaml'));
  expect(execFileSync(process.execPath, configure, { cwd: root, encoding: 'utf8' })).toContain(
    'Keeping existing'
  );
});

it('does not activate a preexisting non-desktop profile during default setup', () => {
  const root = workspace();
  mkdirSync(join(root, '.local/personal'), { recursive: true });
  const filename = join(root, '.local/personal/config.yaml');
  const original = 'database:\n  connectionString: postgresql://database.example.com/store\n';
  writeFileSync(filename, original);
  expect(() => execFileSync(process.execPath, configure, { cwd: root, stdio: 'pipe' })).toThrow();
  expect(readFileSync(filename, 'utf8')).toBe(original);
  expect(() => realpathSync(join(root, 'config/local.yaml'))).toThrow();
});

it('prepares PostgreSQL separately and uses the desktop SQLite profile for local Web', () => {
  const root = workspace();
  execFileSync(process.execPath, [...configure, '--postgres'], { cwd: root });
  const web = join(root, 'config/web.local.yaml');
  const config = configSchema.parse(YAML.parse(readFileSync(web, 'utf8')));
  expect(config.personal).toBeNull();
  expect(config.database).toBeNull();
  expect(() => realpathSync(join(root, 'config/local.yaml'))).toThrow();
  writeFileSync(web, '# existing Web configuration\n');
  execFileSync(process.execPath, configure, { cwd: root });
  const desktop = realpathSync(join(root, 'config/local.yaml'));
  expect(desktop).toBe(
    realpathSync(join(root, '..', '.' + basename(root) + '-keeco-host', 'config.yaml'))
  );
  execFileSync(process.execPath, configure, { cwd: root });
  execFileSync(process.execPath, [...configure, '--postgres'], { cwd: root });
  expect(realpathSync(join(root, 'config/local.yaml'))).toBe(desktop);
  expect(readFileSync(web, 'utf8')).toBe('# existing Web configuration\n');
});

it('selects the requested development profile before starting services', () => {
  const root = workspace();
  execFileSync(process.execPath, [...configure, '--postgres'], { cwd: root });
  const run = (args: string[]) => {
    const result = spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), resolve('scripts/dev.ts'), ...args],
      { cwd: root, encoding: 'utf8', timeout: 5_000 }
    );
    expect(result.status).toBe(1);
    return result.stderr;
  };
  expect(run(['web'])).toContain('配置不可用');
  expect(run(['web', '--config', 'config/web.local.yaml'])).toContain(
    'Configure an independent PostgreSQL database'
  );
  expect(run(['desktop', '--config', 'config/web.local.yaml'])).toContain(
    'Local development requires a personal SQLite data root'
  );
  expect(run(['weeb'])).toContain('Usage: npm run dev');
});

it('warns about ignored configuration without exposing or deleting recovery secrets', () => {
  const config = configSchema.parse({
    identity: { mode: 'local-default', legacyPasswordPepper: 'private-recovery-value' }
  });
  const warnings = configurationDeprecations(config);
  expect(warnings).toHaveLength(2);
  expect(warnings.join('\n')).not.toContain('private-recovery-value');
  expect(config.identity.legacyPasswordPepper).toBe('private-recovery-value');
  expect(configurationDeprecations(configSchema.parse({}))).toEqual([]);
});

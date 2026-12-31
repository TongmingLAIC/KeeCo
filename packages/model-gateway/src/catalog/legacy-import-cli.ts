import { LegacyImportError } from './legacy-import-schema.js';

export const LEGACY_IMPORT_CLI_USAGE = `Usage:
  node scripts/import-legacy-models.mjs --config <yaml> --source <schema> --target <schema>
  node scripts/import-legacy-models.mjs --config <yaml> --source <schema> --target <schema> --apply --plan-digest <hex>

Default is dry-run (zero target writes). --config, --source and --target are required.
There is no implicit YAML path. Configuration is YAML only; environment variables are ignored.
Apply binds to a previously reviewed plan digest.`;

export interface LegacyImportCliArgs {
  readonly config: string;
  readonly source: string;
  readonly target: string;
  readonly apply: boolean;
  readonly planDigest?: string;
}

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new LegacyImportError('invalid_cli', `${name} 需要提供值`);
  }
  return value;
}

export function parseLegacyImportCliArgs(argv: string[]): LegacyImportCliArgs {
  if (argv.includes('--help') || argv.includes('-h')) {
    throw new LegacyImportError('usage', LEGACY_IMPORT_CLI_USAGE);
  }
  const config = flagValue(argv, '--config');
  const source = flagValue(argv, '--source');
  const target = flagValue(argv, '--target');
  if (!config || !source || !target) {
    throw new LegacyImportError('invalid_cli', LEGACY_IMPORT_CLI_USAGE);
  }
  const apply = argv.includes('--apply');
  const planDigest = flagValue(argv, '--plan-digest');
  if (apply && !planDigest) {
    throw new LegacyImportError(
      'plan_digest_required',
      'apply requires --plan-digest from a reviewed dry-run'
    );
  }
  if (!apply && planDigest) {
    throw new LegacyImportError('invalid_cli', '--plan-digest 只能与 --apply 一起使用');
  }
  return apply && planDigest
    ? { config, source, target, apply: true, planDigest }
    : { config, source, target, apply: false };
}

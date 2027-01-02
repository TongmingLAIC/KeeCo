import { LegacyImportError } from './legacy-import-schema.js';

export const LEGACY_IMPORT_CLI_USAGE = `用法：
  node scripts/import-legacy-models.mjs --config <yaml> --source <schema> --target <schema>
  node scripts/import-legacy-models.mjs --config <yaml> --source <schema> --target <schema> --apply --plan-digest <hex>

默认执行 dry-run（目标零写入）。必须提供 --config、--source 与 --target。
不提供隐式 YAML 路径（no implicit YAML path）。配置仅支持 YAML；环境变量会被忽略。
apply 绑定到之前已审核的计划摘要。`;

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
      'apply 需要已审核的 dry-run 提供的 --plan-digest'
    );
  }
  if (!apply && planDigest) {
    throw new LegacyImportError('invalid_cli', '--plan-digest 只能与 --apply 一起使用');
  }
  return apply && planDigest
    ? { config, source, target, apply: true, planDigest }
    : { config, source, target, apply: false };
}

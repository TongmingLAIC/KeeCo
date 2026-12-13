/**
 * One-shot tenant skill library sync: brings the builtin office scenario
 * skills and the extended (externally curated) library up to the shipped
 * definitions. Idempotent — unchanged content replays to the same revision;
 * changed content publishes a new immutable revision; withdrawn skills keep
 * the admin's decision and are reported as skipped.
 *
 * Usage: npx tsx scripts/sync-skill-library.ts [--config <yaml>] [--tenant <id>]
 * (tenant defaults to `local`; requires `npm run build:server` once so the
 * workspace packages under node_modules resolve to their dist builds.)
 */
import { configPath, loadConfig } from '@keeco/config';
import { ensureRecommendedSkills } from '@keeco/plugins/office/scenario-skills';
import { ensureExtendedSkillLibrary } from '@keeco/plugins/skills/library-content';
import { SkillService, SqlSkillStore, type SkillRecord } from '@keeco/skills';
import { createPool, postgresEngine } from '@keeco/storage';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const tenantId = flag('--tenant') ?? 'local';

const config = await loadConfig(configPath(args));
if (!config.database)
  throw new Error('database configuration is required to sync the skill library');
const pool = createPool(config.database, (error) => {
  console.error('database connection error', error?.message);
});
const service = new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })));

const report = (label: string, skill: SkillRecord): void => {
  const state =
    skill.latestRevisionStatus === 'ready' && !skill.latestRevisionRevoked
      ? `rev ${skill.latestRevisionNumber}`
      : skill.latestRevisionRevoked
        ? 'revoked (skipped upgrade)'
        : 'no ready revision';
  console.log(`  ${label.padEnd(34)} ${skill.name}  [${state}]`);
};

let failures = 0;
try {
  console.log(`Syncing scenario-recommended skills for tenant ${tenantId}:`);
  for (const id of [
    'document',
    'research',
    'analysis',
    'meeting',
    'project',
    'presentation'
  ] as const) {
    try {
      const pins = await ensureRecommendedSkills(service, tenantId, { id, revision: 1 });
      for (const pin of pins) {
        const skill = await service.getSkill(tenantId, { id: pin.skillId });
        report(`${skill.key} (via ${id})`, skill);
      }
    } catch (error) {
      failures += 1;
      console.error(`  scenario ${id} failed:`, error instanceof Error ? error.message : error);
    }
  }
  console.log(`Syncing extended skill library for tenant ${tenantId}:`);
  try {
    for (const skill of await ensureExtendedSkillLibrary(service, tenantId)) {
      report(skill.key, skill);
    }
  } catch (error) {
    failures += 1;
    console.error('  extended library failed:', error instanceof Error ? error.message : error);
  }
} finally {
  await pool.end();
}
if (failures > 0) {
  console.error(`${failures} sync failure(s); see above`);
  process.exitCode = 1;
}

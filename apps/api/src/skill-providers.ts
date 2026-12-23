import contributions, {
  type SkillProvider as Provider
} from '@keeco/plugins/composition/bindings/skill.provider';
import type { SkillService, SkillRecord } from '@keeco/skills';
import type { PlatformRuntime } from './runtime.js';

type SkillProvider = Provider<SkillService, SkillRecord>;
const providers: readonly SkillProvider[] = contributions;
if (new Set(providers.map((provider) => provider.packageKey)).size !== providers.length)
  throw new Error('Duplicate skills provider');

export const skillGuides = providers.flatMap(({ guide, packageKey }) => {
  if (!guide) return [];
  if (guide.supply.packageKey !== packageKey) throw new Error('Skill guide owner mismatch');
  return [guide];
});
export const installedSkillProviders = providers.flatMap(({ installed }) =>
  installed ? [installed] : []
);

export function bundledSkillProvider(packageKey: string) {
  return providers.find((item) => item.installedOnly && item.packageKey === packageKey);
}

export async function assembleSkillProviders(
  runtime: Pick<PlatformRuntime, 'composition' | 'context'>,
  skills: SkillService
) {
  const setup: { provider: SkillProvider; context: import('@keeco/cordis').Context }[] = [];
  for (const provider of providers) {
    const context = provider.create
      ? (
          await runtime.composition.mount({
            name: provider.packageKey,
            plugin: provider.create(skills)
          })
        ).ctx
      : runtime.context;
    setup.push({ provider, context });
  }
  return async (tenantId: string, active: ReadonlySet<string>) => {
    for (const { provider, context } of setup) {
      if (provider.installedOnly && !active.has(provider.packageKey)) continue;
      await provider.ensure?.(context, tenantId);
    }
  };
}

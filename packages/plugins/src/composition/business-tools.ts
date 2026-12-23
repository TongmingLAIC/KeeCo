import type { BuiltinToolContribution } from '../modules/types.js';
import contributions from './bindings/business.tools.js';

type Factory = (typeof contributions)[number][number]['create'];
// A host must satisfy all factory input types, including ports shared by several plugins.
type Options = Factory extends (options: infer Ports) => unknown ? Ports : never;
const factories: {
  order: number;
  create(options: Options): readonly BuiltinToolContribution[];
}[] = contributions.flat();
factories.sort((a, b) => a.order - b.order);

/** Shared API/Worker composition. Hosts supply their existing authorized services. */
export function createBusinessToolContributions<T extends Options>(
  options: T & { services?: readonly BuiltinToolContribution[] }
): BuiltinToolContribution[] {
  return [...(options.services ?? []), ...factories.flatMap((factory) => factory.create(options))];
}

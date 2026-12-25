import type { Plugin } from '@keeco/cordis';
export interface CreatorProvider<
  Host,
  CreatorKind extends string,
  CreatorContribution,
  CreatorDomain
> {
  name: string;
  kind: CreatorKind;
  factory: string;
  create(): CreatorContribution;
  plugin(contribution: CreatorContribution): Plugin.Object;
  domain(host: Host, module?: Record<string, unknown>): CreatorDomain;
  example?(model: { id: string; catalogId: string; revisionDigest: string }): unknown;
}

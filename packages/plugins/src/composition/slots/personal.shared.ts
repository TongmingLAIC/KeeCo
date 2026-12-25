import type { Principal } from '@keeco/contracts';
import type { ZodObject } from 'zod';

export interface SharedPluginTool {
  name: string;
  title: string;
  description: string;
  schema: ZodObject;
  readOnly: boolean;
  call(
    owner: Extract<Principal, { kind: 'local-owner' }>,
    args: Record<string, unknown>,
    grantId: string
  ): Promise<unknown>;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Each sharing provider adds its service dependency by declaration merging.
export interface PersonalSharedServices {}
export interface PersonalSharedPlugin {
  domain: string;
  tools(services: PersonalSharedServices): SharedPluginTool[];
}

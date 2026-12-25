import type { ZodType } from 'zod';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { ManagementPort } from './workspace.management.js';

export interface ManagementTools {
  specs(domain: string): readonly { id: string; schema: ZodType }[];
  tools(domain: string, resolve: () => ManagementPort | undefined): BuiltinToolContribution[];
}

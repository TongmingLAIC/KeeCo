import type { GenuiService } from '@keeco/genui';
import type { BuiltinToolContribution } from '../../modules/types.js';
export type SessionInteractionTools = (
  resolve: () => { genui: GenuiService } | null
) => BuiltinToolContribution[];

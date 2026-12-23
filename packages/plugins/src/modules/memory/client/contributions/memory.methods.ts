import type { MemoryMethods } from '@keeco/shared/pluginUI/memoryMethods';
import {
  parseWorkMethod,
  splitScenes,
  teamMethodBlock,
  teamMethodBlocks,
  workMethodText
} from '../../work-methods';
const value = { parseWorkMethod, splitScenes, teamMethodBlock, teamMethodBlocks, workMethodText };
export default { value: value satisfies MemoryMethods };

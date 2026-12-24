import { researchNativeTools } from '../index.js';

export default {
  order: 30,
  value: [
    {
      order: 30,
      create: ({ research }: { research?: Parameters<typeof researchNativeTools>[0] }) =>
        research ? researchNativeTools(research) : []
    }
  ]
};

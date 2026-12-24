import { skillCreatorTools, skillOptimizerTools } from '../index.js';

export default {
  order: 50,
  value: [
    {
      order: 60,
      create: ({ creator }: { creator?: Parameters<typeof skillCreatorTools>[0] }) =>
        creator ? skillCreatorTools(creator) : []
    },
    {
      order: 80,
      create: ({ optimization }: { optimization?: Parameters<typeof skillOptimizerTools>[0] }) =>
        optimization ? skillOptimizerTools(optimization) : []
    }
  ]
};

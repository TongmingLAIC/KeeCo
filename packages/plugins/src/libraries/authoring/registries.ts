import { CreatorRegistry, createCreatorRegistryPlugin } from '@keeco/creator-runtime';
import {
  OptimizationRegistry,
  createOptimizationRegistryPlugin
} from '@keeco/optimization-runtime';
import { creatorSessionOwnedTools } from './creator.js';
import { optimizationSessionOwnedTools, type OptimizationHost } from './optimization.js';

export function createAuthoringRegistries() {
  const optimizationRegistry = new OptimizationRegistry();
  const creatorRegistry = new CreatorRegistry();
  return {
    creatorRegistry,
    optimizationRegistry,
    creatorRegistration: (register?: CreatorRegistry['register']) => ({
      name: '@keeco/creator-runtime',
      plugin: createCreatorRegistryPlugin(creatorRegistry, register)
    }),
    optimizationRegistration: (register?: OptimizationRegistry['register']) => ({
      name: '@keeco/optimization-runtime',
      plugin: createOptimizationRegistryPlugin(optimizationRegistry, register)
    })
  };
}

export function authoringSessionOwnedTools(
  creator: CreatorRegistry,
  optimization: OptimizationHost | null
) {
  return [
    ...creatorSessionOwnedTools(creator),
    ...(optimization ? optimizationSessionOwnedTools(optimization) : [])
  ];
}

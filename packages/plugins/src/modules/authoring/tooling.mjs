export default {
  async 'authoring.creators'() {
    const { CreatorRegistry, CreatorService, MemoryCreatorStore, creatorDigest, SqlCreatorStore } =
      await import('@keeco/creator-runtime');
    const { agentCreatorContribution, creatorAgentSpec } = await import('@keeco/agent-creator');
    const { skillCreatorContribution } = await import('@keeco/skill-creator');
    return {
      CreatorRegistry,
      CreatorService,
      MemoryCreatorStore,
      creatorDigest,
      SqlCreatorStore,
      agentCreatorContribution,
      creatorAgentSpec,
      skillCreatorContribution
    };
  },
  async 'authoring.optimizers'() {
    const { OptimizationRegistry, OptimizationService, SqlOptimizationStore, budgetSchema } =
      await import('@keeco/optimization-runtime');
    const { agentOptimizerContribution } = await import('@keeco/agent-optimizer');
    const { skillOptimizerContribution } = await import('@keeco/skill-optimizer');
    return {
      OptimizationRegistry,
      OptimizationService,
      SqlOptimizationStore,
      budgetSchema,
      agentOptimizerContribution,
      skillOptimizerContribution
    };
  }
};

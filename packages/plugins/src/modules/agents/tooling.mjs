export default {
  async 'workflow.authoring'() {
    const {
      WorkflowAuthoringService,
      openSqliteAgentPlatformStore,
      WorkflowLifecycleService,
      SqlAgentPlatformStore,
      WorkflowDebugService
    } = await import('@keeco/plugins/agents');
    return {
      WorkflowAuthoringService,
      openSqliteAgentPlatformStore,
      WorkflowLifecycleService,
      SqlAgentPlatformStore,
      WorkflowDebugService
    };
  }
};

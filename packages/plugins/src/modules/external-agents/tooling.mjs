export default {
  async 'agents.acp'() {
    const { DesktopAgentRpc } =
      await import('../../../dist/modules/external-agents/desktop-rpc.js');
    const { discoverNativeAcp } =
      await import('../../../dist/modules/external-agents/native-acp-config.js');
    return { DesktopAgentRpc, discoverNativeAcp };
  },
  async 'agents.codex'() {
    const { AgentRpc } = await import('../../../dist/modules/external-agents/rpc.js');
    const { CodexNativeLibrary } = await import('@keeco/plugins/external-agents');
    const { codexLaunchArgs } = await import('../../../dist/modules/external-agents/codex.js');
    const { CodexPresentation } =
      await import('../../../dist/modules/external-agents/codex-presentation.js');
    return { AgentRpc, CodexNativeLibrary, codexLaunchArgs, CodexPresentation };
  },
  async 'agents.desktop'() {
    const {
      discoverCodexExecutable,
      DesktopExternalAgentLibrary,
      CodexConnection,
      ClaudeConnection,
      openExternalAgentStore,
      CodexNativeLibrary,
      ZCodeNativeLibrary,
      desktopAgentConfig
    } = await import('@keeco/plugins/external-agents');
    return {
      discoverCodexExecutable,
      DesktopExternalAgentLibrary,
      CodexConnection,
      ClaudeConnection,
      openExternalAgentStore,
      CodexNativeLibrary,
      ZCodeNativeLibrary,
      desktopAgentConfig
    };
  },
  async 'agents.workbuddy'() {
    const { createWorkbuddyNativeHost } =
      await import('../../../dist/modules/external-agents/workbuddy-native.js');
    return { createWorkbuddyNativeHost };
  },
  async 'agents.running'() {
    const { readCodexRunning } =
      await import('../../../dist/modules/external-agents/native-running.js');
    return { readCodexRunning };
  },
  async 'agents.openclaw'() {
    const { OpenClawNativeLibrary } =
      await import('../../../dist/modules/external-agents/openclaw-library.js');
    return { OpenClawNativeLibrary };
  }
};

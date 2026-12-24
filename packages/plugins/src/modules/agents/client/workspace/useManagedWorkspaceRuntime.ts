import { useCallback, useEffect, useRef, useState } from 'react';
import { agentCenterApi } from '../api/endpoints';
import { ApiError, apiProblemCode, type AgentLaunchResult } from '@keeco/shared/api';

// Shared app client for the installation launch contract. Runtime state
// and ServiceRoute authority come from AgentExecution -> Sandbox, never from
// the retired managed-agent runtime status endpoint.
export function useManagedWorkspaceRuntime(
  agentID: string | undefined,
  _runtimePrefix: string | undefined,
  hasCompletedLaunchContext: boolean
) {
  void _runtimePrefix;
  const [launchResult, setLaunchResult] = useState<AgentLaunchResult>();
  const [launchPending, setLaunchPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [failureCode, setFailureCode] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const startedAgent = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!agentID) return;

    const launchKey = `${agentID}:${attempt}`;
    if (startedAgent.current === launchKey) return;

    // A completed launch context may already have a live runtime; still call
    // Launch so the ServiceRoute target stays authoritative and idempotent.
    startedAgent.current = launchKey;
    setFailed(false);
    setFailureCode(undefined);
    setLaunchResult(undefined);
    setLaunchPending(true);
    let active = true;
    void hasCompletedLaunchContext;
    void agentCenterApi
      .launch(agentID)
      .then((result) => {
        if (!active) return;
        if (result.targetKind !== 'installation' && result.context.targetKind !== 'installation') {
          setFailed(true);
          setFailureCode('agent_installation_launch_required');
          return;
        }
        setLaunchResult(result);
      })
      .catch((error: unknown) => {
        if (!active) return;
        if (error instanceof ApiError) setFailureCode(apiProblemCode(error));
        setFailed(true);
      })
      .finally(() => {
        if (active) setLaunchPending(false);
      });

    return () => {
      active = false;
      if (startedAgent.current === launchKey) {
        startedAgent.current = undefined;
      }
    };
  }, [agentID, attempt, hasCompletedLaunchContext]);

  const retry = useCallback(() => {
    setAttempt((value) => value + 1);
  }, []);

  return {
    launchResult,
    launchPending,
    failed,
    failureCode,
    retry
  };
}

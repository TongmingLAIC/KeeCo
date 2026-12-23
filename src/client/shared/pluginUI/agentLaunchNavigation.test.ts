import { describe, expect, it } from 'vitest';
import {
  agentMentionNavigationState,
  readAgentMentionNavigationState
} from './agentLaunchNavigation';

describe('agent collaboration navigation', () => {
  it('retains the exact store instance and refuses malformed instance references without downgrading', () => {
    const agent = {
      id: '019f0000-0000-7000-8000-000000000001',
      name: '报告智能体',
      installationId: '019f0000-0000-7000-8000-000000000002'
    };
    expect(readAgentMentionNavigationState(agentMentionNavigationState(agent))).toMatchObject(
      agent
    );
    for (const installationId of ['', null, 1, 'wrong']) {
      expect(
        readAgentMentionNavigationState({ mentionAgent: { ...agent, installationId } })
      ).toBeUndefined();
    }
  });
  it('round-trips a validated directed-mention navigation state', () => {
    const state = agentMentionNavigationState({
      id: 'grant-report',
      name: '报告智能体',
      subtitle: '整理项目进展'
    });

    expect(readAgentMentionNavigationState(state)).toEqual({
      id: 'grant-report',
      name: '报告智能体',
      subtitle: '整理项目进展',
      avatarUrl: undefined
    });
    expect(readAgentMentionNavigationState({ mentionAgent: { id: '', name: '报告智能体' } })).toBe(
      undefined
    );
  });
});

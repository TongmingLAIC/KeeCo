import { describe, expect, it } from 'vitest';
import type { AvailableAgentGrant } from '@keeco/shared/api';
import {
  agentMatchesKeyword,
  presentAgentAuthorization,
  presentAgentEnvironmentStatus,
  presentAgentInspectionStatus,
  presentAgentReleaseStatus,
  presentAgentSourceKind,
  presentCatalogRelease,
  presentCatalogSourceLine,
  presentEditingStatus
} from './agentCatalogPresentation';

describe('agentCatalogPresentation', () => {
  it('maps source / inspection / environment labels', () => {
    expect(presentAgentSourceKind('oci')).toBe('OCI 镜像（已停用）');
    expect(presentAgentInspectionStatus('passed')).toEqual({
      label: '检查通过',
      color: 'success'
    });
    expect(presentAgentEnvironmentStatus('needs_resolution')).toEqual({
      label: '待完善',
      color: 'warning'
    });
    expect(presentAgentInspectionStatus('risk_accepted')).toEqual({
      label: '风险已接受',
      color: 'warning'
    });
    expect(presentAgentReleaseStatus('stable')).toEqual({
      label: '稳定版已发布',
      color: 'success'
    });
  });

  it('never leaks unknown source, inspection, environment, release or grant codes', () => {
    expect(presentAgentSourceKind('some_future_source' as never)).toBe('其他来源');
    expect(presentAgentInspectionStatus('some_future_status' as never)).toEqual({
      label: '检查状态未知'
    });
    expect(presentAgentEnvironmentStatus('some_future_status' as never)).toEqual({
      label: '环境状态未知'
    });
    expect(presentAgentReleaseStatus('some_future_status' as never)).toEqual({
      label: '发布状态未知'
    });
    const grant = {
      grant: {
        grantId: 'g1',
        tenantId: 't1',
        agentId: 'agent-a',
        currentReleaseId: 'r1',
        ownerUserId: 'u1',
        displayName: '助手',
        status: 'some_future_status' as AvailableAgentGrant['grant']['status'],
        visibility: { scope: 'tenant', userIds: [] },
        pinned: false,
        grantedAt: '2026-01-01T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z'
      },
      release: {
        releaseId: 'r1',
        agentId: 'agent-a',
        revisionId: 'rev-1',
        revisionDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        key: 'office-assistant',
        name: '助手',
        description: '',
        tags: [],
        channel: 'stable',
        plugins: [],
        surfaces: [],
        sandbox: false,
        status: 'published',
        publishedAt: '2026-01-01T00:00:00Z'
      }
    } satisfies AvailableAgentGrant;
    expect(presentAgentAuthorization('agent-a', [grant])).toMatchObject({
      label: '授权状态未知'
    });
  });

  it('presents grant authorization with visibility detail', () => {
    expect(presentAgentAuthorization('agent-a', undefined)).toEqual({ label: '未授权' });
    const grant = {
      grant: {
        grantId: 'g1',
        tenantId: 't1',
        agentId: 'agent-a',
        currentReleaseId: 'r1',
        ownerUserId: 'u1',
        displayName: '助手',
        status: 'enabled',
        visibility: { scope: 'tenant', userIds: [] },
        pinned: false,
        grantedAt: '2026-01-01T00:00:00Z',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z'
      },
      release: {
        releaseId: 'r1',
        agentId: 'agent-a',
        revisionId: 'rev-1',
        revisionDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        key: 'office-assistant',
        name: '助手',
        description: '',
        tags: [],
        channel: 'stable',
        plugins: [],
        surfaces: [],
        sandbox: false,
        status: 'published',
        publishedAt: '2026-01-01T00:00:00Z'
      }
    } satisfies AvailableAgentGrant;
    expect(presentAgentAuthorization('agent-a', [grant])).toEqual({
      label: '已授权',
      color: 'success',
      detail: '全员'
    });
    expect(
      presentAgentAuthorization('agent-a', [
        {
          ...grant,
          grant: {
            ...grant.grant,
            status: 'disabled',
            visibility: { scope: 'users', userIds: ['u1', 'u2'] }
          }
        }
      ])
    ).toMatchObject({ label: '已停用', detail: '指定成员 · 2 人' });
  });

  it('keeps the draft being edited distinct from the published channel', () => {
    expect(
      presentCatalogSourceLine({ id: 'a', name: '研发助手', version: 18, sourceKind: 'native' })
    ).toBe('平台原生 · 草稿');
    expect(
      presentCatalogSourceLine({
        id: 'a',
        name: '研发助手',
        version: 18,
        sourceKind: 'native',
        releaseStatus: 'stable'
      })
    ).toBe('平台原生 · 正式版');
    expect(
      presentCatalogSourceLine({ id: 'a', name: '报告', version: 1, sourceKind: 'source' })
    ).toBe('源代码 · 导入尚未开放');
    expect(
      presentEditingStatus({
        sourceLabel: '平台原生',
        draftVersion: 18,
        dirty: true,
        publishedLabel: '正式版 · 11-04 16:20'
      })
    ).toBe('平台原生 · 草稿修订 18 · 有未保存修改 · 当前正式版 正式版 · 11-04 16:20');
    expect(presentCatalogRelease('stable')).toBe('正式版已发布');
    expect(presentCatalogRelease(undefined)).toBe('未发布');
  });

  it('filters agents by keyword across name description and source', () => {
    expect(
      agentMatchesKeyword(
        {
          id: 'a1',
          name: 'KeeCo 办公助手',
          description: '办公场景',
          version: 1,
          sourceKind: 'native'
        },
        '办公'
      )
    ).toBe(true);
    expect(
      agentMatchesKeyword(
        { id: 'a1', name: 'Redis', description: '', version: 1, sourceKind: 'oci' },
        'git'
      )
    ).toBe(false);
    expect(
      agentMatchesKeyword(
        { id: 'a1', name: 'Redis', description: '', version: 1, sourceKind: 'oci' },
        'oci'
      )
    ).toBe(true);
  });
});

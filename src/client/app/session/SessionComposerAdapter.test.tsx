import { OfficeComposerIntegrationProvider } from '@keeco/plugins/documents/client/OfficeComposerIntegration';
import { templateSessionState } from '@keeco/plugins/documents/client/materialDraft';
import * as office from '@keeco/plugins/documents/client/api/office';
import { SessionComposerIntegrationProvider } from '@keeco/shared/pluginUI/sessionComposerIntegration';
import {
  OfficeWritingFeedbackProvider,
  useOfficeRevisionRequest,
  usePublishOfficeWriters
} from '@keeco/plugins/documents/client/OfficeWritingFeedback';
import { updateUserTaskDefaults } from '../pages/userTaskDefaults';
import '../plugins/permissionSlots';

import { ConfigProvider } from 'antd';
import { prepareWorkContextChange } from '../../shared/auth/workContextNavigation';
/**
 * 统一 Session — SessionComposerAdapter 迁入 test (US10).
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase (US14).
 * What is asserted: one send goes through the view hook's one-shot admission
 * (server-issued token), a refused admission keeps the text for retry, and
 * the draft persists per scope without ever becoming a "sent" fact.
 *
 * 本轮技能 (US11): only admission-sealable revisions are offered, the
 * selection rides the submit payload verbatim, drift is surfaced (the server
 * re-verifies anyway), a Skill Hub「使用」prefill selects the pinned revision,
 * agent publications refuse appended skills, and steering preserves capability
 * selections for the next turn without resubmitting them to the active run.
 *
 * 2026-10-01 G1/G5: the in-session runtime mode rides the submit as an exact
 * {id, revision} pin with the same drift discipline; capability selections
 * (model/knowledge/plugins/execution options/runtime mode) and uploaded
 * attachment refs survive a reload — attachments restore by re-fetching the
 * REAL server views, never by reconstructing them.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { loadSessionCapabilities, saveSessionDocumentReferences } from './sessionDraft';
import {
  OfficePreviewProvider,
  OfficePreviewDock,
  useOfficePreview
} from '@keeco/plugins/documents/client/OfficePreview';
import type { OfficeSelection } from '@keeco/shared/api/types/office';
import { ApiError } from '@keeco/shared/api/errors';
import { OfficeReferenceSettings } from '@keeco/plugins/documents/client/OfficeReferenceSettings';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SessionComposerAdapter from './SessionComposerAdapter';
import { MobileDraftEntryContext } from '../useMobileDraftEntry';
import { HomeSelectionContext } from '../homeSelection';
import { setMessageAppendMode } from '../../shared/systemAppearance/messageAppendMode';
import type { SessionDraftScope } from './sessionDraft';
import { initialSessionViewState } from './sessionReducer';
import type { UseSessionViewResult } from './useSessionView';

const externalCatalog = vi.hoisted(() => ({
  agents: [] as import('@keeco/contracts').ExternalAgentAvailability[]
}));
/** Mutable compact-viewport flag behind the useMobileForm mock. */
const viewport = vi.hoisted(() => ({ compact: false }));
vi.mock('../../shared/hooks/useMobileForm', () => ({
  useMobileForm: () => viewport.compact
}));
const mobileMediaPicker = vi.hoisted(() => ({
  error: '',
  busy: false,
  readyForEntry: true,
  noCamera: false,
  nativeCapture: { photo: vi.fn() },
  selectPhotos: vi.fn(),
  selectFile: vi.fn()
}));
const shareTarget = vi.hoisted(() => vi.fn<(text: (value: string) => void) => void>());
vi.mock('./useMobileMediaPicker', () => ({
  useMobileMediaPicker: (
    _: unknown,
    disabled: boolean,
    _scope: string,
    receive: (value: string) => void
  ) => {
    if (!disabled) shareTarget(receive);
    return mobileMediaPicker.noCamera
      ? { ...mobileMediaPicker, nativeCapture: undefined }
      : mobileMediaPicker;
  }
}));
vi.mock('@keeco/plugins/external-agents/client/hooks/useExternalAgents', () => ({
  useExternalAgents: () => ({
    data: externalCatalog,
    loading: false,
    error: undefined,
    refresh: async () => {}
  })
}));

const documentSelection: OfficeSelection = {
  documentId: 'doc',
  version: 2,
  digest: 'a'.repeat(64),
  format: 'docx',
  name: '报告.docx',
  label: '第一段',
  blockId: 'p1'
};
vi.mock('@keeco/plugins/documents/client/OfficeDocumentEditor', () => ({
  officeProposalSummary: () => '修改第一段',
  OfficeDocumentEditor: ({
    onSelection,
    onRequestAgentEdit,
    onClose
  }: {
    onSelection?: (selection: OfficeSelection) => void;
    onRequestAgentEdit?: (selection: OfficeSelection) => void;
    onClose: () => void;
  }) => {
    useEffect(() => {
      onSelection?.(documentSelection);
    }, [onSelection]);
    return (
      <>
        <button onClick={() => onRequestAgentEdit?.(documentSelection)}>引用第一段</button>
        <button
          onClick={() =>
            onRequestAgentEdit?.({
              ...documentSelection,
              documentId: 'data',
              name: '明细.xlsx',
              format: 'xlsx',
              blockId: undefined,
              sheetId: 's1',
              range: 'A1:C4',
              label: '第一季度'
            })
          }
        >
          引用明细表
        </button>
        <button
          onClick={() =>
            onRequestAgentEdit?.({
              ...documentSelection,
              format: 'pdf',
              name: '报告.pdf',
              blockId: undefined,
              page: 1,
              startCharacter: 0,
              endCharacter: 3
            })
          }
        >
          引用 PDF 原文
        </button>
        <button onClick={onClose}>关闭协作文档</button>
        <OfficeReferenceSettings documentId="doc" />
      </>
    );
  }
}));

const get = vi.hoisted(() => vi.fn());
const listWatches = vi.hoisted(() => vi.fn());
const command = vi.hoisted(() => vi.fn());
const removeGrant = vi.hoisted(() => vi.fn());
/** @KeeBot 转交：常驻主会话绑定与导航出口的测试手柄。 */
const keeHome = vi.hoisted(() => ({
  current: { homeSessionId: 'kee-home' as string | undefined, residentStatus: 'active' }
}));
const router = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('./residentHomeSession', () => ({
  useKeeHomeSession: () => keeHome.current
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => router.navigate
}));
/** Mutable skills catalog behind the useSelfSkills mock. */
const skills = vi.hoisted(() => ({
  current: [] as unknown[],
  unavailable: null as 'standard' | 'published' | null
}));
const skillPin = vi.hoisted(() => vi.fn());
vi.mock('../../shared/api/pluginResources', () => ({
  pluginResourcesApi: { sessionSelection: skillPin }
}));
vi.mock('@keeco/plugins/agents/client/useInstalledSessionAgents', () => ({
  useInstalledSessionAgents: () => ({ data: [], isLoading: false, error: null, refetch: vi.fn() })
}));
vi.mock('@keeco/plugins/skills/client/useSessionSkills', () => ({
  useSessionSkills: () => ({
    data: skills.current,
    unavailable: skills.unavailable,
    isLoading: false,
    error: null,
    refetch: async () => ({ data: { skills: skills.current } })
  })
}));
/** Mutable runtime-mode catalog behind the useRuntimeModes mock. */
const runtimeModes = vi.hoisted(() => ({ current: undefined as unknown }));
const modelCatalog = vi.hoisted(() => ({ current: [] as unknown[] }));
/** Attachment endpoint handles for restore tests. */
const attachmentsApi = vi.hoisted(() => ({ get: vi.fn(), upload: vi.fn() }));
vi.mock('@keeco/shared/api/client', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/client')>()),
  apiGet: (path: string, ...args: unknown[]) =>
    path === '/api/v1/documents/comparisons' ? listWatches() : get(path, ...args),
  apiCommand: command,
  apiRemove: removeGrant
}));
const auth = vi.hoisted(() => ({ local: false, remote: false, owner: false }));
vi.mock('./SessionAccess', async (load) => ({
  ...(await load<typeof import('./SessionAccess')>()),
  useRemoteSession: () =>
    auth.remote
      ? {
          deviceId: 'computer',
          sessionId: 'session-one',
          grantId: auth.owner ? 'pair' : 'grant',
          pairingId: 'pair'
        }
      : null
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    user: auth.local
      ? { kind: 'local-owner', id: 'user', ownerId: 'user' }
      : { id: 'user', accountId: 'user' },
    status: 'authenticated'
  })
}));
vi.mock('@keeco/shared/auth/authChallengeContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/auth/authChallengeContext')>();
  return { ...actual, useAuthChallenge: () => ({ requestLogin: vi.fn() }) };
});

vi.mock('@keeco/shared/hooks', () => ({
  useAgentCatalog: () => ({
    data: [{ id: 'published-agent', name: '已发布智能体' }],
    isLoading: false
  }),
  useSelfExecutionModels: () => ({ data: modelCatalog.current }),
  useSelfSkills: () => ({
    data: skills.current,
    isLoading: false,
    error: null,
    refetch: async () => ({ data: skills.current })
  }),
  useRuntimeModes: () => ({ data: runtimeModes.current, isLoading: false, error: null })
}));
vi.mock('@keeco/plugins/agents/client/hooks/catalog', () => ({
  useAgentCatalog: () => ({
    data: [{ id: 'published-agent', name: '已发布智能体' }],
    isLoading: false
  }),
  useSelfExecutionModels: () => ({ data: modelCatalog.current }),
  useSelfSkills: () => ({
    data: skills.current,
    isLoading: false,
    error: null,
    refetch: async () => ({ data: skills.current })
  }),
  useRuntimeModes: () => ({ data: runtimeModes.current, isLoading: false, error: null })
}));
vi.mock('@keeco/plugins/skills/client/hooks/skills', () => ({
  useAgentCatalog: () => ({
    data: [{ id: 'published-agent', name: '已发布智能体' }],
    isLoading: false
  }),
  useSelfExecutionModels: () => ({ data: modelCatalog.current }),
  useSelfSkills: () => ({
    data: skills.current,
    isLoading: false,
    error: null,
    refetch: async () => ({ data: skills.current })
  }),
  useRuntimeModes: () => ({ data: runtimeModes.current, isLoading: false, error: null })
}));
const planApi = vi.hoisted(() => vi.fn());
const compactApi = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ status: 'compacted', throughSeq: 4 })
);
const permissionApi = vi.hoisted(() => ({ get: vi.fn(), change: vi.fn() }));
const goalApi = vi.hoisted(() => ({ list: vi.fn(), control: vi.fn() }));
/** Mutable session command catalog behind the useComposerCommandCatalog mock. */
const commandCatalog = vi.hoisted(() => ({
  current: [] as import('@keeco/contracts').SessionCommandDefinition[]
}));
const taskMode = (
  mode: 'ask' | 'plan' | 'execute'
): import('@keeco/contracts').SessionCommandAction => ({
  type: 'task-mode',
  mode
});
/** The session commands shipped with every standard installation. */
const shippedCommands: import('@keeco/contracts').SessionCommandDefinition[] = [
  {
    id: 'ask',
    command: '/ask',
    name: '问答',
    description: '读取资料、理解代码，不修改项目',
    plugin: '@keeco/plugins/command-ask',
    version: '0.1.0',
    action: taskMode('ask')
  },
  {
    id: 'plan',
    command: '/plan',
    name: '计划',
    description: '调查并整理实施方案，等待你审阅',
    plugin: '@keeco/plugins/command-plan',
    version: '0.1.0',
    action: taskMode('plan')
  },
  {
    id: 'execute',
    command: '/execute',
    name: '执行',
    description: '按当前权限实施并验证结果',
    plugin: '@keeco/plugins/command-execute',
    version: '0.1.0',
    action: taskMode('execute')
  },
  {
    id: 'goal',
    command: '/goal',
    name: '目标',
    description: '持续推进直到目标达成并验证结果',
    plugin: '@keeco/plugins/command-goal',
    version: '0.1.0',
    action: { type: 'goal' }
  },
  {
    id: 'compact',
    command: '/compact',
    name: '压缩',
    description: '由模型自动总结此前的对话上下文',
    plugin: '@keeco/plugins/command-compact',
    version: '0.1.0',
    action: { type: 'compact' }
  },
  {
    id: 'permission',
    command: '/permission',
    name: '权限',
    description: '切换操作批准方式',
    plugin: '@keeco/plugins/command-permission',
    version: '0.1.0',
    action: { type: 'permission' }
  }
];
vi.mock('./sessionApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sessionApi')>()),
  getSessionPlanReview: planApi,
  compactSessionContext: compactApi,
  getRunApprovalMode: permissionApi.get,
  changeRunApprovalMode: permissionApi.change,
  listSessionGoals: goalApi.list,
  controlSessionGoal: goalApi.control
}));
const projectFolder = vi.hoisted(() => ({ path: undefined as string | undefined, revision: 0 }));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({
  listProjects: async () => ({
    available: true,
    projects: [{ id: 'target-project', name: '目标项目', description: '', lifecycle: 'active' }]
  }),
  getProject: async () => ({
    project: {
      id: 'target-project',
      name: '目标项目',
      lifecycle: 'active',
      folderRevision: projectFolder.revision,
      ...(projectFolder.path
        ? {
            localFolder: { path: projectFolder.path },
            auxiliaryFolders: [{ id: 'docs', path: '/work/docs', access: 'read' }]
          }
        : {})
    }
  })
}));
vi.mock('@keeco/plugins/knowledge/client/KnowledgeSourcePicker', () => ({
  KnowledgeSourcePicker: () => null
}));
vi.mock('@keeco/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@keeco/shared/api')>();
  return {
    ...actual,
    getAgentAttachment: attachmentsApi.get,
    uploadAgentAttachment: attachmentsApi.upload
  };
});
vi.mock('@keeco/components/advanced/ComposerCommandCatalog', () => ({
  useComposerCommandCatalog: () => commandCatalog.current,
  useCommandCatalogDemand: () => {},
  useReservedComposerCommands: () => []
}));
vi.mock('@keeco/components/advanced/AgentInputComposer', () => ({
  AgentInputComposer: ({
    inputRef,
    value,
    onValueChange,
    onSubmit,
    onModifiedSubmit,
    submitDisabled,
    submitLabel,
    hasAdditionalContent,
    placeholder,
    leadingChrome,
    inputContext,
    attachedTop,
    contextControls,
    folderMentions,
    usageMeter,
    slotActions,
    extensionActions,
    commands,
    compact,
    capabilities = [],
    pluginControl,
    runtimeModes: runtimeModeControl,
    attachments,
    onFilesSelected,
    agents,
    selectedParticipants = [],
    onSelectedParticipantsChange,
    models,
    modelsError,
    modelUnavailableReason,
    onModelsReload,
    onModelChange,
    onModelParameterChange,
    permission,
    taskMode,
    permissionPending,
    inputDisabled,
    features,
    onAttachmentRemove,
    onPermissionChange,
    execution,
    alert
  }: {
    inputRef?: import('react').RefObject<HTMLTextAreaElement | null>;
    models?: readonly { modelId: string }[];
    modelsError?: string;
    modelUnavailableReason?: string;
    onModelsReload?: () => void;
    onModelChange?: (id: string) => void;
    onModelParameterChange?: (id: string, value: string) => void;
    permission?: string;
    taskMode?: import('@keeco/components/advanced/TaskModeControl').TaskModeSelection;
    permissionPending?: boolean;
    inputDisabled?: boolean;
    features?: Partial<
      import('@keeco/components/advanced/AgentInputComposer').AgentInputComposerFeatures
    >;
    onAttachmentRemove?: (id: string) => void;
    onPermissionChange?: (mode: 'full_access') => void;
    execution?: { busy: boolean; stop?: { disabled?: boolean; onAction: () => void } };
    alert?: {
      message: string;
      actionLabel?: string;
      onAction?: () => void;
      onDismiss?: () => void;
    };
    value: string;
    onValueChange: (value: string) => void;
    onSubmit: () => void;
    onModifiedSubmit?: () => void | Promise<void>;
    submitDisabled?: boolean;
    submitLabel?: string;
    hasAdditionalContent?: boolean;
    placeholder?: string;
    leadingChrome?: import('react').ReactNode;
    inputContext?: import('react').ReactNode;
    attachedTop?: import('react').ReactNode;
    contextControls?: import('react').ReactNode;
    folderMentions?: readonly string[];
    usageMeter?: import('react').ReactNode;
    slotActions?: readonly import('@keeco/components/advanced/AgentInputComposer').AgentInputComposerSlotAction[];
    commands?: readonly import('@keeco/components/advanced/AgentInputComposer').AgentInputComposerCommand[];
    extensionActions?: readonly { id: string; label: string; onSelect: () => void }[];
    pluginControl?: { onOpen?: () => void; panel?: import('react').ReactNode; count: number };
    compact?: { disabledReason?: string; pending?: boolean; onExecute(): void };
    capabilities?: readonly {
      id: string;
      label: string;
      error?: string;
      disabledReason?: string;
      onOpen?: () => void;
      onToggle: (item: { id: string; selected: boolean }, selected: boolean) => void;
      items: readonly { id: string; name: string; selected: boolean; warning?: string }[];
    }[];
    runtimeModes?: {
      selected?: { name?: string };
      catalog?: { items?: { id: string; revision: string; name?: string }[] };
      onSelect: (mode: unknown) => void;
      onReset?: () => void;
    };
    attachments?: { localId: string; name: string; state: string }[];
    onFilesSelected?: (files: File[]) => void;
    agents?: { id: string; name: string }[];
    selectedParticipants?: { id: string; name: string; kind: 'agent' }[];
    onSelectedParticipantsChange?: (agents: { id: string; name: string; kind: 'agent' }[]) => void;
  }) => (
    <>
      {modelsError && !modelUnavailableReason ? (
        <button onClick={onModelsReload}>{modelsError}</button>
      ) : null}
      {slotActions?.map((action) => (
        <button
          key={action.id}
          disabled={Boolean(action.disabledReason)}
          onClick={action.onExecute}
        >
          {action.label}
        </button>
      ))}
      {compact ? (
        <button
          disabled={Boolean(compact.disabledReason || compact.pending)}
          onClick={compact.onExecute}
        >
          压缩
        </button>
      ) : null}
      {commands
        ?.filter((command) => command.onExecute)
        .map((command) => (
          <button key={command.id} disabled={command.disabled} onClick={command.onExecute}>
            {command.name}
          </button>
        ))}
      <button onClick={() => onModelParameterChange?.('reasoning.effort', 'high')}>
        high-effort
      </button>
      <output data-testid="permission-mode">{permission}</output>
      {models?.map((model) => (
        <button key={model.modelId} onClick={() => onModelChange?.(model.modelId)}>
          {model.modelId}
        </button>
      ))}
      <output data-testid="task-mode">{taskMode?.value}</output>
      <output data-testid="goal-mode">{taskMode?.goal?.active ? 'goal' : 'single'}</output>
      <button
        disabled={Boolean(taskMode?.goal?.disabledReason)}
        onClick={() => taskMode?.goal?.onSelect()}
      >
        goal-task
      </button>
      <button
        disabled={Boolean(taskMode?.disabledReason || taskMode?.unavailableModes?.plan)}
        onClick={() => taskMode?.onChange('plan')}
      >
        plan-task
      </button>
      <button
        disabled={Boolean(taskMode?.disabledReason)}
        onClick={() => taskMode?.onChange('execute')}
      >
        execute-task
      </button>
      <button disabled={permissionPending} onClick={() => onPermissionChange?.('full_access')}>
        full-access
      </button>
      {pluginControl?.panel}
      <button onClick={pluginControl?.onOpen}>edit-plugins</button>
      <output data-testid="plugin-count">{pluginControl?.count}</output>
      {leadingChrome}
      {inputContext}
      {attachedTop}
      {contextControls}
      <output data-testid="folder-mentions">{JSON.stringify(folderMentions)}</output>
      {usageMeter}
      <output data-testid="composer-features">{JSON.stringify(features)}</output>
      {alert ? (
        <p role="alert">
          <span>{alert.message}</span>
          {alert.actionLabel ? (
            <button type="button" onClick={alert.onAction}>
              {alert.actionLabel}
            </button>
          ) : null}
          <button type="button" aria-label="关闭错误提示" onClick={alert.onDismiss}>
            关闭
          </button>
        </p>
      ) : null}
      <textarea
        ref={inputRef}
        aria-label="message"
        disabled={inputDisabled}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onValueChange(e.target.value)}
      />
      <output data-testid="submit-label">{submitLabel}</output>
      <output data-testid="additional-content">{String(Boolean(hasAdditionalContent))}</output>
      <button disabled={submitDisabled} onClick={onSubmit}>
        send
      </button>
      {onModifiedSubmit ? (
        <button disabled={submitDisabled} onClick={onModifiedSubmit}>
          send-modified
        </button>
      ) : null}
      {execution?.busy ? (
        <button disabled={execution.stop?.disabled} onClick={execution.stop?.onAction}>
          stop
        </button>
      ) : null}
      {(agents ?? []).map((agent) => (
        <button
          key={agent.id}
          onClick={() =>
            onSelectedParticipantsChange?.([...selectedParticipants, { ...agent, kind: 'agent' }])
          }
        >
          {agent.name}
        </button>
      ))}
      <button onClick={() => onSelectedParticipantsChange?.([])}>clear-agent</button>
      <input
        aria-label="upload"
        type="file"
        onChange={(event) => onFilesSelected?.(Array.from(event.target.files ?? []))}
      />
      {(extensionActions ?? []).map((action) => (
        <button key={action.id} type="button" onClick={action.onSelect}>
          {action.label}
        </button>
      ))}
      <button type="button" onClick={() => capabilities.forEach((group) => group.onOpen?.())}>
        browse-capabilities
      </button>
      {capabilities.map((group) => (
        <div key={group.id} role="listbox" aria-label={group.label}>
          {group.disabledReason ? <p>{group.disabledReason}</p> : null}
          {group.error ? <p role="alert">{group.error}</p> : null}
          {group.items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={item.selected}
              onClick={() => group.onToggle(item, !item.selected)}
            >
              {item.name}
            </button>
          ))}
          {group.items
            .filter((item) => item.selected)
            .map((item) => (
              <button
                key={`chip-${item.id}`}
                type="button"
                aria-label={`移除${group.label} ${item.name}`}
                title={item.warning}
                onClick={() => group.onToggle(item, false)}
              />
            ))}
        </div>
      ))}
      {runtimeModeControl ? (
        <>
          <output data-testid="runtime-mode-name">{runtimeModeControl.selected?.name ?? ''}</output>
          <button
            type="button"
            onClick={() => {
              const item = runtimeModeControl.catalog?.items?.[0];
              if (item) runtimeModeControl.onSelect(item);
            }}
          >
            pick-mode
          </button>
          <button type="button" onClick={() => runtimeModeControl.onReset?.()}>
            clear-mode
          </button>
        </>
      ) : null}
      {(attachments ?? []).map((item) => (
        <span key={item.localId}>
          {`${item.name}:${item.state}`}
          <button onClick={() => onAttachmentRemove?.(item.localId)}>移除附件 {item.name}</button>
        </span>
      ))}
    </>
  )
}));
beforeEach(() => {
  defaultRead.failed = false;
  defaultRead.refetch.mockReset();
  auth.local = false;
  auth.remote = false;
  auth.owner = false;
  listWatches.mockReset().mockResolvedValue({ items: [] });
  skillPin.mockReset().mockImplementation(async (installationId) => {
    const choice = (
      skills.current as { id: string; latestRevisionId: string; storeInstallationId: string }[]
    ).find((entry) => entry.storeInstallationId === installationId);
    if (!choice) throw new Error('技能安装不可用');
    return {
      skills: [
        {
          skillId: choice.id,
          revisionId: choice.latestRevisionId,
          storeInstallationId: installationId
        }
      ]
    };
  });
  projectFolder.path = undefined;
  projectFolder.revision = 0;
  externalCatalog.agents = [];
  permissionApi.get.mockReset().mockResolvedValue({ mode: 'on_demand', revision: 0 });
  permissionApi.change.mockReset().mockResolvedValue({ mode: 'full_access', revision: 1 });
  get.mockReset().mockResolvedValue({ items: [], recommendations: [] });
  goalApi.list.mockReset().mockResolvedValue({ goals: [] });
  goalApi.control.mockReset().mockResolvedValue({ goal: undefined });
  commandCatalog.current = shippedCommands;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  commandCatalog.current = [];
  skills.current = [];
  skills.unavailable = null;
  runtimeModes.current = undefined;
  modelCatalog.current = [];
  viewport.compact = false;
  mobileMediaPicker.error = '';
  mobileMediaPicker.noCamera = false;
  mobileMediaPicker.nativeCapture.photo.mockReset();
  mobileMediaPicker.selectPhotos.mockReset();
  mobileMediaPicker.selectFile.mockReset();
  localStorage.clear();
  sessionStorage.clear();
});

it('consumes a navigation prefill once across remounts while preserving the unsent draft', async () => {
  const prefill = { text: '创建定时任务', key: 'navigation-1', oncePerNavigation: true };
  const view = renderWithProps(hookWith(okSubmit()), { prefill });
  await waitFor(() =>
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('创建定时任务')
  );
  view.unmount();
  renderWithProps(hookWith(okSubmit()), { prefill });
  await waitFor(() =>
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('创建定时任务')
  );
});

it('persists shared text only in the originating draft and never submits it automatically', async () => {
  const submit = okSubmit();
  const view = renderWithProps(hookWith(submit), {});
  const message = () => screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(message(), { target: { value: '原稿' } });
  const receive = shareTarget.mock.calls.at(-1)![0];
  act(() => receive('附言'));
  expect(message().value).toBe('原稿\n附言');
  view.rerenderWith({ scope: 'project:second' });
  fireEvent.change(message(), { target: { value: '另一份草稿' } });
  act(() => receive('补充'));
  expect(message().value).toBe('另一份草稿');
  view.unmount();
  renderWithProps(hookWith(submit), {});
  expect(message().value).toBe('原稿\n附言\n补充');
  expect(submit).not.toHaveBeenCalled();
});

it('selects skill creation ahead of an unsent request and leaves it editable', async () => {
  const view = renderWithProps(hookWith(okSubmit()), {});
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '整理会议纪要' } });
  view.rerenderWith({
    prefill: { text: '/skill-creator ', key: 'skill-menu', oncePerNavigation: true }
  });
  await waitFor(() => expect(input.value).toBe('/skill-creator 整理会议纪要'));
});

it.each([undefined, '019f0000-0000-7000-8000-000000000004'])(
  'keeps a store launch pin through prefill, remount, and submission (%s)',
  async (storeInstallationRevisionId) => {
    const skill = {
      skillId: '019f0000-0000-7000-8000-000000000001',
      revisionId: '019f0000-0000-7000-8000-000000000002',
      storeInstallationId: '019f0000-0000-7000-8000-000000000003',
      ...(storeInstallationRevisionId ? { storeInstallationRevisionId } : {})
    };
    const submit = okSubmit();
    const view = renderWithProps(hookWith(submit), {
      prefill: {
        key: 'store-launch',
        text: '处理材料',
        skillReference: { ...skill, name: '材料摘要' }
      }
    });
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new') ?? 'null')).toEqual([
        skill
      ])
    );
    expect(submit).not.toHaveBeenCalled();
    view.unmount();
    renderWithProps(hookWith(submit), {});
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({ skills: [skill], text: '处理材料' })
      )
    );
  }
);

const compositionPins = Array.from({ length: 9 }, (_, index) => ({
  skillId: `019f0000-0000-7000-8000-${String(index + 1).padStart(12, '0')}`,
  revisionId: '019f0000-0000-7000-8000-000000000100',
  storeInstallationId: '019f0000-0000-7000-8000-000000000200'
}));

it('keeps every composition pin through navigation, draft restore and submission', async () => {
  const selected = compositionPins.slice(0, 2);
  const submit = okSubmit();
  const prefill = {
    key: 'composition-navigation',
    text: '整理材料',
    oncePerNavigation: true,
    skillReferences: selected.map((pin) => ({ ...pin, name: '材料处理' }))
  };
  const view = renderWithProps(hookWith(submit), { prefill });
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new') ?? 'null')).toEqual(
      selected
    )
  );
  expect(screen.getAllByRole('button', { name: '移除技能 材料处理' })).toHaveLength(1);
  expect(submit).not.toHaveBeenCalled();
  view.unmount();
  renderWithProps(hookWith(submit), { prefill });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ skills: selected, text: '整理材料' })
    )
  );
});

it('preserves a full selection and the draft when a new store launch exceeds capacity', async () => {
  const selected = compositionPins.slice(0, 8).map((pin, index) => ({
    ...pin,
    storeInstallationId: `019f0000-0000-7000-8000-${String(300 + index).padStart(12, '0')}`
  }));
  localStorage.setItem('keeco.session.skills.user.new', JSON.stringify(selected));
  localStorage.setItem('keeco.session.draft.user.new', '原有草稿');
  const submit = okSubmit();
  const prefill = {
    key: 'full-composition',
    text: '新任务',
    oncePerNavigation: true,
    skillReference: { ...compositionPins[8]!, name: '新技能' }
  };
  const view = renderWithProps(hookWith(submit), { prefill });
  expect(await screen.findByText('最多选择 8 项技能；请先移除部分选择，再重试添加。')).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual(selected);
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  expect(submit).not.toHaveBeenCalled();
  view.unmount();
  renderWithProps(hookWith(submit), { prefill });
  expect(await screen.findByRole('button', { name: '重试添加技能' })).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: '移除技能 已选择技能' })[0]!);
  fireEvent.click(screen.getByRole('button', { name: '重试添加技能' }));
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual([
      ...selected.slice(1),
      compositionPins[8]
    ])
  );
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('原有草稿\n新任务');
});

it('cancels a capacity conflict without reapplying the navigation after remount', async () => {
  const selected = compositionPins.slice(0, 8);
  localStorage.setItem('keeco.session.skills.user.new', JSON.stringify(selected));
  const prefill = {
    key: 'dismiss-full',
    text: '不应追加',
    oncePerNavigation: true,
    skillReferences: [{ ...compositionPins[8]!, name: '新技能' }]
  };
  const view = renderWithProps(hookWith(okSubmit()), { prefill });
  fireEvent.click(await screen.findByRole('button', { name: '不添加' }));
  view.unmount();
  renderWithProps(hookWith(okSubmit()), { prefill });
  expect(screen.queryByRole('button', { name: '重试添加技能' })).toBeNull();
  expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual(selected);
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('');
});

it('replaces duplicate skill pins as one complete composition without losing unrelated selections', async () => {
  const prior = compositionPins.slice(0, 7);
  localStorage.setItem('keeco.session.skills.user.new', JSON.stringify(prior));
  const changed = { ...compositionPins[0]!, revisionId: '019f0000-0000-7000-8000-000000000101' };
  renderWithProps(hookWith(okSubmit()), {
    prefill: {
      key: 'replace-group',
      text: '',
      skillReferences: [changed, compositionPins[7]!].map((pin) => ({ ...pin, name: '整组技能' }))
    }
  });
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual([
      ...prior.slice(1),
      changed,
      compositionPins[7]
    ])
  );
  expect(screen.queryByRole('button', { name: '重试添加技能' })).toBeNull();
});

it('rejects a whole overflowing group without changing an overlapping saved revision', async () => {
  const selected = compositionPins.slice(0, 8);
  localStorage.setItem('keeco.session.skills.user.new', JSON.stringify(selected));
  const replacement = { ...selected[0]!, revisionId: '019f0000-0000-7000-8000-000000000101' };
  renderWithProps(hookWith(okSubmit()), {
    prefill: {
      key: 'whole-conflict',
      text: '',
      skillReferences: [replacement, compositionPins[8]!].map((pin) => ({
        ...pin,
        name: '整组技能'
      }))
    }
  });
  expect(await screen.findByRole('button', { name: '重试添加技能' })).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual(selected);
});

it('refuses an invalid group without retaining its valid first member', async () => {
  const selected = [compositionPins[0]!];
  localStorage.setItem('keeco.session.skills.user.new', JSON.stringify(selected));
  renderWithProps(hookWith(okSubmit()), {
    prefill: {
      key: 'invalid-group',
      text: '不应追加',
      skillReferences: [
        { ...compositionPins[1]!, name: '有效项' },
        { ...compositionPins[2]!, revisionId: '', name: '失效项' }
      ]
    }
  });
  expect(await screen.findByText('技能安装已变化，请从技能目录重新选择。')).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual(selected);
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('');
});

it('selects and removes a complete picker composition as one choice', async () => {
  const selections = compositionPins.slice(0, 2);
  skills.current = [
    {
      ...sealableSkill,
      id: selections[0]!.skillId,
      storeInstallationId: selections[0]!.storeInstallationId,
      latestRevisionId: selections[0]!.revisionId,
      name: '整组处理',
      selections
    }
  ];
  skillPin.mockResolvedValue({ skills: selections });
  const submit = okSubmit();
  renderComposer(hookWith(submit));
  fireEvent.click(screen.getByRole('button', { name: 'browse-capabilities' }));
  fireEvent.click(await screen.findByRole('option', { name: '整组处理' }));
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new') ?? 'null')).toEqual(
      selections
    )
  );
  expect(screen.queryByText('所选技能暂不可用，请检查安装状态或移除后发送')).toBeNull();
  expect(screen.getAllByRole('button', { name: '移除技能 整组处理' })).toHaveLength(1);
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '整组处理材料' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ skills: selections }))
  );
  fireEvent.click(screen.getByRole('button', { name: '移除技能 整组处理' }));
  await waitFor(() => expect(localStorage.getItem('keeco.session.skills.user.new')).toBeNull());
});

it('keeps the full draft when a picker composition exceeds the remaining capacity', async () => {
  const selected = compositionPins.slice(0, 7).map((pin, index) => ({
    ...pin,
    storeInstallationId: `019f0000-0000-7000-8000-${String(300 + index).padStart(12, '0')}`
  }));
  const selections = compositionPins.slice(7, 9);
  localStorage.setItem('keeco.session.skills.user.new', JSON.stringify(selected));
  skills.current = [
    {
      ...sealableSkill,
      id: selections[0]!.skillId,
      storeInstallationId: selections[0]!.storeInstallationId,
      latestRevisionId: selections[0]!.revisionId,
      name: '超额组合',
      selections
    }
  ];
  skillPin.mockResolvedValue({ skills: selections });
  renderComposer(hookWith(okSubmit()));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留原文' } });
  fireEvent.click(await screen.findByRole('option', { name: '超额组合' }));
  expect(await screen.findByText('最多选择 8 项技能，请先移除部分技能后重试。')).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual(selected);
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留原文');
});

it('ignores a late response from the earlier installation of the same skill', async () => {
  const second = {
    ...sealableSkill,
    name: '第二个安装',
    storeInstallationId: '019f0000-0000-7000-8000-000000000099'
  };
  skills.current = [sealableSkill, second];
  let finish!: (result: unknown) => void;
  skillPin.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  renderComposer(hookWith(okSubmit()));
  fireEvent.click(await screen.findByRole('option', { name: sealableSkill.name }));
  fireEvent.click(screen.getByRole('option', { name: second.name }));
  const newest = {
    skillId: second.id,
    revisionId: second.latestRevisionId,
    storeInstallationId: second.storeInstallationId
  };
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new') ?? 'null')).toEqual([
      newest
    ])
  );
  await act(async () =>
    finish({ skills: [{ ...newest, storeInstallationId: sealableSkill.storeInstallationId }] })
  );
  expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual([newest]);
});

it('refuses a group that changes while the selection request is pending', async () => {
  const selections = compositionPins.slice(0, 2);
  const choice = {
    ...sealableSkill,
    id: selections[0]!.skillId,
    storeInstallationId: selections[0]!.storeInstallationId,
    latestRevisionId: selections[0]!.revisionId,
    name: '变化的组合',
    selections
  };
  skills.current = [choice];
  let finish!: (result: unknown) => void;
  skillPin.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const view = renderWithProps(hookWith(okSubmit()), {});
  fireEvent.click(await screen.findByRole('option', { name: choice.name }));
  skills.current = [{ ...choice, selections: [selections[0]!, compositionPins[2]!] }];
  view.rerenderWith({});
  await act(async () => finish({ skills: selections }));
  expect(await screen.findByText('技能安装已变化，请刷新后重试。')).toBeTruthy();
  expect(localStorage.getItem('keeco.session.skills.user.new')).toBeNull();
});

it('updates a changed composition in place without removing the application or losing the draft', async () => {
  const old = compositionPins.slice(0, 2);
  localStorage.setItem('keeco.session.skills.user.new', JSON.stringify(old));
  skills.current = [
    {
      ...sealableSkill,
      id: old[0]!.skillId,
      storeInstallationId: old[0]!.storeInstallationId,
      latestRevisionId: old[0]!.revisionId,
      name: '扩充的组合',
      selections: compositionPins.slice(0, 3)
    }
  ];
  const submit = okSubmit();
  renderComposer(hookWith(submit));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '原来的任务正文' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  expect(submit).not.toHaveBeenCalled();
  expect(await screen.findByText('已安装的技能组合发生变化，请更新选择。')).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual(old);
  skillPin.mockResolvedValueOnce({ skills: compositionPins.slice(0, 3) });
  fireEvent.click(screen.getByRole('button', { name: '更新选择 · 扩充的组合' }));
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new')!)).toEqual(
      compositionPins.slice(0, 3)
    )
  );
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '原来的任务正文',
        skills: compositionPins.slice(0, 3)
      })
    )
  );
});

it('preserves an old unpinned skill draft but refuses to submit it without the installation', async () => {
  localStorage.setItem(
    'keeco.session.skills.user.new',
    JSON.stringify([{ skillId: 'old-skill', revisionId: 'old-revision' }])
  );
  const submit = okSubmit();
  renderWithProps(hookWith(submit), {});
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留我的内容' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  expect(submit).not.toHaveBeenCalled();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留我的内容');
  expect(localStorage.getItem('keeco.session.skills.user.new')).toContain('old-skill');
});

const hookWith = (
  submit: ReturnType<typeof vi.fn>,
  state: Partial<Record<string, unknown>> = {}
): UseSessionViewResult =>
  ({
    state: { ...initialSessionViewState, status: 'ready', ...state },
    submitting: false,
    submit,
    stop: vi.fn(),
    withdraw: vi.fn(),
    rename: vi.fn(),
    archive: vi.fn(),
    refresh: vi.fn()
  }) as unknown as UseSessionViewResult;

it('submits the selected peer model and task mode without carrying local permission settings', async () => {
  auth.remote = true;
  auth.owner = true;
  const submit = okSubmit();
  renderWithProps(
    hookWith(submit, {
      session: {
        id: 'session-one',
        remoteAccess: { deviceId: 'computer', actions: ['read', 'input.submit'] }
      },
      connection: 'live'
    }),
    { scope: 'session:session-one', remoteComposer: { models: [{ modelId: 'mac-model' }] } }
  );
  fireEvent.click(screen.getByText('mac-model'));
  fireEvent.click(screen.getByText('plan-task'));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '整理方案' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      text: '整理方案',
      attachments: [],
      kind: 'advance',
      modelId: 'mac-model',
      executionOptions: { taskMode: 'plan' }
    })
  );
});

it('sends an ordinary peer message even when the source session last ran in plan mode', async () => {
  auth.remote = true;
  const submit = okSubmit();
  renderWithProps(
    hookWith(submit, {
      session: {
        id: 'session-one',
        lastTaskMode: 'plan',
        remoteAccess: { deviceId: 'computer', actions: ['read', 'input.submit'] }
      },
      connection: 'live'
    }),
    { scope: 'session:session-one' }
  );
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '接着讨论' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith({ text: '接着讨论', attachments: [], kind: 'advance' })
  );
  expect(screen.queryByText('审阅实施方案')).toBeNull();
});

it.each(['accepted', 'attached', 'queued'])(
  'can stop %s input before a run exists and keep typing',
  async (status) => {
    const submit = vi.fn().mockResolvedValue({ ok: true, disposition: 'queued' });
    const session = hookWith(submit, {
      inputs: [{ id: 'pending', inputSeq: 1, kind: 'advance', status }]
    });
    renderComposer(session);
    fireEvent.click(screen.getByRole('button', { name: 'stop' }));
    expect(session.stop).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '补充说明' } });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'send' }).hasAttribute('disabled')).toBe(false)
    );
    fireEvent.click(screen.getByText('send'));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({ text: '补充说明', kind: 'queue' })
      )
    );
    await waitFor(() =>
      expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('')
    );
    expect(screen.queryByText(/已加入队列/)).toBeNull();
  }
);

it('retains an installed Agent instance when a failed draft is retried', async () => {
  const submit = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: '暂不可用' })
    .mockResolvedValueOnce({ ok: true });
  renderWithProps(hookWith(submit), {
    agentId: '019f0000-0000-7000-8000-000000000001',
    agentName: '报告智能体',
    agentInstallationId: '019f0000-0000-7000-8000-000000000002',
    agentInstallationRevisionId: '019f0000-0000-7000-8000-000000000003'
  });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留本次安装与正文' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toContain(
    '保留本次安装与正文'
  );
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  for (const call of submit.mock.calls)
    expect(call[0]).toMatchObject({
      agentId: '019f0000-0000-7000-8000-000000000001',
      agentInstallationId: '019f0000-0000-7000-8000-000000000002',
      agentInstallationRevisionId: '019f0000-0000-7000-8000-000000000003'
    });
});

it('submits the catalog-selected agent and removes its binding after deselection', async () => {
  const submit = vi.fn().mockResolvedValue({ ok: true });
  function Composer() {
    const [agent, setAgent] = useState<{ id: string; name: string }>();
    return (
      <SessionComposerAdapter
        scope="new"
        session={hookWith(submit)}
        agentId={agent?.id}
        agentName={agent?.name}
        onAgentChange={setAgent}
      />
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <Composer />
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '已发布智能体' }));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '使用所选智能体' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'published-agent' }))
  );
  fireEvent.click(screen.getByText('clear-agent'));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '恢复普通会话' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1]?.[0]).not.toHaveProperty('agentId');
});

function renderComposer(
  session: UseSessionViewResult,
  assistant?: import('react').ContextType<typeof HomeSelectionContext>,
  draftEntry?: import('react').ContextType<typeof MobileDraftEntryContext>
): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <HomeSelectionContext value={assistant}>
            <MobileDraftEntryContext value={draftEntry}>
              <SessionComposerAdapter scope="new" session={session} />
            </MobileDraftEntryContext>
          </HomeSelectionContext>
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
  return client;
}

it.each([
  ['本机选取', true, false, 'user', '选定文字'],
  ['本机唤起', true, false, 'user', undefined],
  ['远端设备', true, true, 'user', '选定文字'],
  ['企业账号', false, false, 'user', '选定文字'],
  ['其他用户', true, false, 'other', '选定文字']
] as const)(
  'keeps the Android assistant in the owner’s unsent personal draft (%s)',
  async (_, local, remote, ownerId, text) => {
    auth.local = local;
    auth.remote = remote;
    const draft = await import('./sessionDraft');
    draft.saveSessionDraft('user', 'new', '原草稿');
    const submit = okSubmit();
    const receive = vi
      .fn()
      .mockImplementationOnce((append: (value?: string) => void) => append(text));
    renderComposer(hookWith(submit), { ownerId, receive });
    const input = screen.getByLabelText('message') as HTMLTextAreaElement;
    const allowed = local && !remote && ownerId === 'user';
    if (allowed) await waitFor(() => expect(document.activeElement).toBe(input));
    else expect(receive).not.toHaveBeenCalled();
    const expected = allowed && text ? '原草稿\n选定文字' : '原草稿';
    expect(input.value).toBe(expected);
    expect(draft.loadSessionDraft('user', 'new')).toBe(expected);
    expect(submit).not.toHaveBeenCalled();
  }
);

it.each([
  ['photo', true, false, 'user', 'photo'],
  ['photos', true, false, 'user', 'photos'],
  ['file', true, false, 'user', 'file'],
  ['photo', false, false, 'user', null],
  ['file', true, true, 'user', null],
  ['photo', true, false, 'other', null]
] as const)(
  'keeps %s launcher requests in the visible local home draft, local %s remote %s owner %s',
  async (destination, local, remote, ownerId, expected) => {
    auth.local = local;
    auth.remote = remote;
    const draft = await import('./sessionDraft');
    draft.saveSessionDraft('user', 'new', '原草稿');
    const submit = okSubmit();
    const take = vi.fn().mockReturnValueOnce(destination);
    renderComposer(hookWith(submit), undefined, { ownerId, take });
    const pickers = {
      photo: mobileMediaPicker.nativeCapture.photo,
      photos: mobileMediaPicker.selectPhotos,
      file: mobileMediaPicker.selectFile
    };
    if (expected) await waitFor(() => expect(pickers[expected]).toHaveBeenCalledTimes(1));
    else expect(take).not.toHaveBeenCalled();
    for (const [name, pick] of Object.entries(pickers))
      if (name !== expected) expect(pick).not.toHaveBeenCalled();
    expect(draft.loadSessionDraft('user', 'new')).toBe('原草稿');
    expect(submit).not.toHaveBeenCalled();
  }
);

it('removes a prior unavailable camera warning when the next launcher request opens files', async () => {
  auth.local = true;
  mobileMediaPicker.noCamera = true;
  const session = hookWith(okSubmit());
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (destination: 'photo' | 'file') => (
    <QueryClientProvider client={client}>
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <MobileDraftEntryContext
            value={{ ownerId: 'user', take: vi.fn().mockReturnValueOnce(destination) }}
          >
            <SessionComposerAdapter scope="new" session={session} />
          </MobileDraftEntryContext>
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
  const view = render(page('photo'));
  expect(await screen.findByText(/当前无法拍照/)).toBeTruthy();
  view.rerender(page('file'));
  await waitFor(() => expect(mobileMediaPicker.selectFile).toHaveBeenCalledOnce());
  expect(screen.queryByText(/当前无法拍照/)).toBeNull();
});

it('selects Codex in the composer without loading projects or sessions', () => {
  externalCatalog.agents = [
    {
      provider: 'codex',
      name: 'Codex',
      aliases: ['codex'],
      installed: true,
      available: true,
      state: 'available',
      message: '',
      installationUrl: 'https://developers.openai.com/codex/cli/',
      authentication: 'signed-in'
    }
  ];
  const onAgentChange = vi.fn();
  renderWithProps(hookWith(okSubmit()), { onAgentChange });
  fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
  expect(onAgentChange).toHaveBeenCalledWith(expect.objectContaining({ id: 'external:codex' }));
  expect(command).not.toHaveBeenCalled();
});

it('sends an external provider separately from published agent IDs and keeps unavailable drafts', async () => {
  externalCatalog.agents = [
    {
      provider: 'codex',
      name: 'Codex',
      aliases: ['codex'],
      installed: true,
      available: true,
      state: 'available',
      message: '已检测到安装',
      installationUrl: 'https://developers.openai.com/codex/cli/',
      authentication: 'not-checked'
    }
  ];
  const submit = vi.fn().mockResolvedValue({ ok: true });
  const rendered = renderWithProps(hookWith(submit), { agentId: 'external:codex' });
  expect(screen.queryByText(/DLP 未覆盖/)).toBeNull();
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '@codex review this' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    externalAgent: 'codex',
    text: '@codex review this'
  });
  expect(submit.mock.calls[0]?.[0].agentId).toBeUndefined();
  expect(submit.mock.calls[0]?.[0].modelId).toBeUndefined();
  externalCatalog.agents[0] = {
    ...externalCatalog.agents[0]!,
    available: false,
    state: 'not-installed',
    message: '未检测到安装'
  };
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留这个任务' } });
  fireEvent.click(screen.getByText('send'));
  await screen.findByRole('link', { name: '打开智能体设置' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(submit).toHaveBeenCalledOnce();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留这个任务');
  rendered.rerenderWith({});
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '@codex 保留这个任务' } });
  fireEvent.click(screen.getByText('send'));
  expect(submit).toHaveBeenCalledOnce();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
    '@codex 保留这个任务'
  );
});

/** Props-exposing render for prefill / agentId transitions. */
function renderWithProps(
  session: UseSessionViewResult,
  props: {
    remoteComposer?: import('@keeco/contracts').PeerSessionComposer;
    contributions?: readonly import('../../shared/pluginUI/composer').SessionComposerContribution[];
    workspaceCommandError?: string;
    freshStartKey?: string;
    renderSurface?: import('react').ComponentProps<typeof SessionComposerAdapter>['renderSurface'];
    attachedTop?: import('react').ReactNode;
    projectContext?: {
      projectId: string | null;
      onChange: (id: string | null) => void;
      onRestore: () => void;
    };
    locked?: boolean;
    focusRequest?: string;
    onSubmitted?: () => void;
    showStart?: boolean;
    scope?: SessionDraftScope;
    agentId?: string;
    agentName?: string;
    agentInstallationId?: string;
    agentInstallationRevisionId?: string;
    onAgentChange?: React.ComponentProps<typeof SessionComposerAdapter>['onAgentChange'];
    commands?: import('@keeco/contracts').SessionCreatorCommand[];
    composerPolicy?: React.ComponentProps<typeof SessionComposerAdapter>['composerPolicy'];
    onPluginHumanInput?: React.ComponentProps<typeof SessionComposerAdapter>['onPluginHumanInput'];
    prefill?: import('react').ComponentProps<typeof SessionComposerAdapter>['prefill'];
    queueEditRequest?: import('react').ComponentProps<
      typeof SessionComposerAdapter
    >['queueEditRequest'];
    onQueueEditSettled?: () => void;
  }
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const scope = props.scope ?? 'new';
  const result = render(
    <QueryClientProvider client={client}>
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <SessionComposerAdapter
            contributions={props.contributions}
            remoteComposer={props.remoteComposer}
            workspaceCommandError={props.workspaceCommandError}
            freshStartKey={props.freshStartKey}
            renderSurface={props.renderSurface}
            attachedTop={props.attachedTop}
            locked={props.locked}
            {...(props.focusRequest ? { focusRequest: props.focusRequest } : {})}
            showStart={props.showStart}
            scope={scope}
            session={session}
            onSubmitted={props.onSubmitted}
            projectContext={props.projectContext}
            agentName={props.agentName}
            agentInstallationId={props.agentInstallationId}
            agentInstallationRevisionId={props.agentInstallationRevisionId}
            onAgentChange={props.onAgentChange}
            {...(props.agentId ? { agentId: props.agentId } : {})}
            {...(props.commands ? { commands: props.commands } : {})}
            composerPolicy={props.composerPolicy}
            onPluginHumanInput={props.onPluginHumanInput}
            {...(props.prefill ? { prefill: props.prefill } : {})}
            queueEditRequest={props.queueEditRequest}
            onQueueEditSettled={props.onQueueEditSettled}
          />
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
  return {
    ...result,
    rerenderWith: (next: typeof props) => {
      void result.rerender(
        <QueryClientProvider client={client}>
          <ConfigProvider theme={{ token: { motion: false } }}>
            <MemoryRouter>
              <SessionComposerAdapter
                contributions={next.contributions}
                workspaceCommandError={next.workspaceCommandError}
                freshStartKey={next.freshStartKey}
                renderSurface={next.renderSurface}
                attachedTop={next.attachedTop}
                locked={next.locked}
                {...(next.focusRequest ? { focusRequest: next.focusRequest } : {})}
                showStart={next.showStart}
                scope={next.scope ?? scope}
                session={session}
                onSubmitted={next.onSubmitted}
                projectContext={next.projectContext}
                agentName={next.agentName}
                agentInstallationId={next.agentInstallationId}
                agentInstallationRevisionId={next.agentInstallationRevisionId}
                onAgentChange={next.onAgentChange}
                {...(next.agentId ? { agentId: next.agentId } : {})}
                {...(next.commands ? { commands: next.commands } : {})}
                composerPolicy={next.composerPolicy}
                onPluginHumanInput={next.onPluginHumanInput}
                {...(next.prefill ? { prefill: next.prefill } : {})}
                queueEditRequest={next.queueEditRequest}
                onQueueEditSettled={next.onQueueEditSettled}
              />
            </MemoryRouter>
          </ConfigProvider>
        </QueryClientProvider>
      );
    }
  };
}

const okSubmit = () => vi.fn().mockResolvedValue({ ok: true, sessionId: 's1' });
const openSessionState = (id = 's1') => ({ session: { id, lifecycle: 'open' } });

it.each([
  ['已发送的内容', ''],
  ['新草稿', '新草稿']
])('clears only the confirmed message from the restored draft "%s"', async (text, expected) => {
  const { saveSessionDraft, loadSessionDraft } = await import('./sessionDraft');
  const scope = 'session:restored';
  saveSessionDraft('user', scope, text);
  const key = `keeco.session.submission.user:${scope}`;
  sessionStorage.setItem(
    key,
    JSON.stringify({
      token: 'server-issued-submission-token',
      recoveredSessionId: 'restored',
      body: JSON.stringify({ kind: 'advance', sessionId: 'restored', text: '已发送的内容' })
    })
  );
  const session = hookWith(okSubmit(), openSessionState('restored'));
  renderWithProps(session, { scope });
  expect(session.refresh).toHaveBeenCalledOnce();
  expect(session.submit).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(screen.queryByRole('status', { name: '发送恢复' })).toBeNull();
  expect(screen.getByLabelText('message')).toHaveProperty('value', expected);
  expect(loadSessionDraft('user', scope)).toBe(expected);
});

it('keeps an existing draft editable until the first read determines how to send it', async () => {
  const submit = okSubmit();
  const session = hookWith(submit, { status: 'loading' });
  const props = { scope: 'session:s1' as const };
  const view = renderWithProps(session, props);
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  const send = screen.getByRole('button', { name: 'send' });
  expect(input.disabled).toBe(false);
  fireEvent.change(input, { target: { value: '补充说明' } });
  fireEvent.click(send);
  expect(submit).not.toHaveBeenCalled();
  expect(send).toHaveProperty('disabled', true);

  session.state = hookWith(submit, { status: 'error', connection: 'offline' }).state;
  view.rerenderWith(props);
  expect(input.value).toBe('补充说明');
  fireEvent.change(input, { target: { value: '补充说明和附件' } });
  expect(send).toHaveProperty('disabled', true);

  session.state = hookWith(submit, openSessionState('another')).state;
  view.rerenderWith(props);
  expect(send).toHaveProperty('disabled', true);

  session.state = hookWith(submit, { ...openSessionState(), liveRun: { runId: 'running' } }).state;
  view.rerenderWith(props);
  expect(submit).not.toHaveBeenCalled();
  expect(input.value).toBe('补充说明和附件');
  fireEvent.click(send);
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ text: '补充说明和附件', kind: 'queue' })
    )
  );
});
it('focuses the composer on a focus request, defers it while locked and resumes after unlock', () => {
  const rendered = renderWithProps(hookWith(okSubmit()), { focusRequest: 'nav-1' });
  const input = screen.getByLabelText('message');
  expect(document.activeElement).toBe(input);
  input.blur(); // native blur: jsdom resets activeElement to body
  expect(document.activeElement).not.toBe(input);
  // A request arriving while the composer is locked stays pending, not consumed.
  rendered.rerenderWith({ focusRequest: 'nav-2', locked: true });
  expect(document.activeElement).not.toBe(input);
  rendered.rerenderWith({ focusRequest: 'nav-2' });
  expect(document.activeElement).toBe(input);
});
it('requests bottom-follow only after a successful send, including queued messages', async () => {
  const submit = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: '发送失败' })
    .mockResolvedValueOnce({ ok: true, sessionId: 's1', disposition: 'queued' });
  const onSubmitted = vi.fn();
  renderWithProps(hookWith(submit, openSessionState()), { scope: 'session:s1', onSubmitted });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '继续处理' } });
  fireEvent.click(screen.getByText('send'));
  await screen.findByText('发送失败');
  expect(onSubmitted).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(1));
});
const keeHandoffCommand = (over: Partial<Record<string, unknown>> = {}) =>
  command.mockImplementation(async (path: string) => {
    if (path === '/api/v1/session-drafts')
      return {
        draftId: 'd1',
        submissionToken: 'token-1234567890',
        expiresAt: '2026-01-01T00:00:00Z'
      };
    if (path === '/api/v1/keebot/handoff')
      return {
        homeSessionId: 'kee-home',
        inputId: 'inp-9',
        inputSeq: 3,
        disposition: 'scheduled',
        replayed: false,
        ...over
      };
    throw new Error('unexpected command path: ' + path);
  });
const draftWithKee = () => {
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '@KeeBot 帮我整理这份资料' } });
  return input;
};
it('hands an @KeeBot message to the resident home session instead of submitting here', async () => {
  const submit = okSubmit();
  const onSubmitted = vi.fn();
  const onAgentChange = vi.fn();
  keeHome.current = { homeSessionId: 'kee-home', residentStatus: 'active' };
  keeHandoffCommand();
  renderWithProps(hookWith(submit, openSessionState()), {
    scope: 'session:s1',
    onSubmitted,
    onAgentChange
  });
  const input = draftWithKee();
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() => expect(router.navigate).toHaveBeenCalledWith('/session/kee-home', {}));
  expect(submit).not.toHaveBeenCalled();
  expect(command).toHaveBeenCalledWith('/api/v1/session-drafts', undefined);
  expect(command).toHaveBeenCalledWith('/api/v1/keebot/handoff', {
    sessionId: 's1',
    text: '@KeeBot 帮我整理这份资料',
    submissionToken: 'token-1234567890'
  });
  expect(onAgentChange).not.toHaveBeenCalled();
  expect(onSubmitted).toHaveBeenCalledTimes(1);
  expect(input.value).toBe('');
});
it('hands off a selected catalog KeeBot agent without a leading mention', async () => {
  const submit = okSubmit();
  const onSubmitted = vi.fn();
  const onAgentChange = vi.fn();
  keeHome.current = { homeSessionId: 'kee-home', residentStatus: 'active' };
  keeHandoffCommand();
  renderWithProps(hookWith(submit, openSessionState()), {
    scope: 'session:s1',
    onSubmitted,
    onAgentChange,
    agentId: '01a2a758-f7e9-7082-95a3-928044834766',
    agentName: 'KeeBot'
  });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '帮我整理这份资料' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() => expect(router.navigate).toHaveBeenCalledWith('/session/kee-home', {}));
  expect(submit).not.toHaveBeenCalled();
  expect(onAgentChange).toHaveBeenCalledWith(undefined);
  expect(onSubmitted).toHaveBeenCalledTimes(1);
});
it('keeps the draft and explains a paused KeeBot instead of submitting locally', async () => {
  const submit = okSubmit();
  keeHome.current = { homeSessionId: 'kee-home', residentStatus: 'active' };
  command.mockImplementation(async (path: string) => {
    if (path === '/api/v1/session-drafts')
      return {
        draftId: 'd1',
        submissionToken: 'token-1234567890',
        expiresAt: '2026-01-01T00:00:00Z'
      };
    if (path === '/api/v1/keebot/handoff')
      throw new ApiError(409, 'KeeBot 已暂停，恢复后才能接手会话消息。', {
        error: { code: 'keebot_paused', message: 'KeeBot 已暂停，恢复后才能接手会话消息。' }
      });
    throw new Error('unexpected command path: ' + path);
  });
  renderWithProps(hookWith(submit, openSessionState()), { scope: 'session:s1' });
  const input = draftWithKee();
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('alert').textContent).toContain('KeeBot 已暂停');
  expect(submit).not.toHaveBeenCalled();
  expect(router.navigate).not.toHaveBeenCalled();
  expect(input.value).toBe('@KeeBot 帮我整理这份资料');
});
it('signals a queued handoff to the opened home session window', async () => {
  const submit = okSubmit();
  keeHome.current = { homeSessionId: 'kee-home', residentStatus: 'active' };
  keeHandoffCommand({ disposition: 'queued' });
  renderWithProps(hookWith(submit, openSessionState()), { scope: 'session:s1' });
  draftWithKee();
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() =>
    expect(router.navigate).toHaveBeenCalledWith('/session/kee-home', {
      state: { keeHandoffQueued: true }
    })
  );
});
it('selects and removes visible skills without changing the draft', async () => {
  skills.current = [sealableSkill];
  const submit = okSubmit();
  renderWithProps(hookWith(submit), { showStart: true });
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '比较这三篇论文的方法。' } });
  await selectFirstSkill();
  expect(input.value).toBe('比较这三篇论文的方法。');
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '移除技能 Word processor' }));
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]?.[0].text).toBe('比较这三篇论文的方法。');
  expect(submit.mock.calls[0]?.[0]).not.toHaveProperty('officeScenario');
  expect(submit.mock.calls[0]?.[0]).not.toHaveProperty('skills');
});

it('fills a selected recommendation as visible text without submitting or adding skills', async () => {
  get.mockImplementation(async (path) =>
    path === '/api/v1/session-recommendations'
      ? {
          recommendations: [
            { id: 'recommendation', title: '跟进重点', prompt: '梳理本周重点事项', source: '重点' }
          ]
        }
      : { items: [] }
  );
  const submit = okSubmit();
  renderWithProps(hookWith(submit), { showStart: true });
  fireEvent.click(await screen.findByRole('button', { name: /跟进重点/ }));
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('梳理本周重点事项');
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]?.[0]).toMatchObject({ text: '梳理本周重点事项' });
  expect(submit.mock.calls[0]?.[0]).not.toHaveProperty('skills');
});

it('keeps the original draft usable when recommendations fail to load', async () => {
  get.mockRejectedValue(new Error('offline'));
  const submit = okSubmit();
  renderWithProps(hookWith(submit), { showStart: true });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '我的要求' } });
  await waitFor(() => expect(get).toHaveBeenCalled());
  expect(screen.queryByRole('group', { name: '为你推荐' })).toBeNull();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]?.[0]).toMatchObject({ text: '我的要求' });
});

it('retains unsent text and attachment drafts while content access is revoked and restored', async () => {
  const draft = await import('./sessionDraft');
  const scope = 'session:existing-session' as const;
  draft.saveSessionAttachmentRefs('user', scope, [
    { fileId: 'file-scene', name: '会议记录.txt', mimeType: 'text/plain', sizeBytes: 20 }
  ]);
  attachmentsApi.get.mockResolvedValue({
    id: 'file-scene',
    name: '会议记录.txt',
    mediaType: 'text/plain',
    sizeBytes: 20,
    status: 'ready'
  });
  const submit = okSubmit();
  const session = hookWith(submit);
  const view = renderWithProps(session, { scope });
  await screen.findByText('会议记录.txt:ready');
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留我的草稿' } });
  session.state = { ...initialSessionViewState, status: 'error', connection: 'revoked' };
  view.rerenderWith({ scope, locked: true });
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留我的草稿');
  expect(draft.loadSessionDraft('user', scope)).toBe('保留我的草稿');
  expect(localStorage.getItem('keeco.session.attachments.user.' + scope)).toContain('file-scene');
  session.state = { ...initialSessionViewState, status: 'ready', connection: 'live' };
  view.rerenderWith({ scope, locked: false });
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留我的草稿');
  expect(screen.getByText('会议记录.txt:ready')).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
});

it('preserves attached materials and selected skills after a failed send', async () => {
  skills.current = [sealableSkill];
  attachmentsApi.get.mockResolvedValue({
    id: 'file-scene',
    name: '会议记录.txt',
    mediaType: 'text/plain',
    sizeBytes: 20,
    status: 'ready'
  });
  localStorage.setItem(
    'keeco.session.attachments.user.new',
    JSON.stringify([
      { fileId: 'file-scene', name: '会议记录.txt', mimeType: 'text/plain', sizeBytes: 20 }
    ])
  );
  const submit = vi.fn().mockResolvedValue({ ok: false, error: '请重试' });
  renderWithProps(hookWith(submit), { showStart: true });
  await waitFor(() => expect(attachmentsApi.get).toHaveBeenCalledWith('file-scene'));
  await selectFirstSkill();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    attachments: [{ fileId: 'file-scene' }],
    skills: [
      {
        skillId: '019f0000-0000-7000-8000-000000000001',
        revisionId: '019f0000-0000-7000-8000-000000000002',
        storeInstallationId: '019f0000-0000-7000-8000-000000000003'
      }
    ]
  });
  expect(screen.getByRole('button', { name: '移除技能 Word processor' })).toBeTruthy();
  expect(localStorage.getItem('keeco.session.attachments.user.new')).toContain('file-scene');
});

/** One active ready skill plus two unsealable ones (never offered). */
const sealableSkill = {
  userInvocable: true,
  storeInstallationId: '019f0000-0000-7000-8000-000000000003',
  id: '019f0000-0000-7000-8000-000000000001',
  name: 'Word processor',
  key: 'linkee.community.0196e5f0',
  status: 'active',
  latestRevisionId: '019f0000-0000-7000-8000-000000000002',
  latestRevisionStatus: 'ready',
  latestRevisionRevoked: false
};
const unsealableSkills = [
  {
    id: 'skl_archived',
    name: 'Archived skill',
    status: 'archived',
    latestRevisionId: 'srev_x',
    latestRevisionStatus: 'ready',
    latestRevisionRevoked: false
  },
  {
    id: 'skl_unready',
    name: 'Unresolved skill',
    status: 'active',
    latestRevisionId: 'srev_y',
    latestRevisionStatus: 'needs_resolution',
    latestRevisionRevoked: false
  },
  {
    id: 'skl_revoked',
    name: 'Revoked skill',
    status: 'active',
    latestRevisionId: 'srev_z',
    latestRevisionStatus: 'ready',
    latestRevisionRevoked: true
  }
];

async function selectFirstSkill() {
  fireEvent.click(screen.getByRole('button', { name: 'browse-capabilities' }));
  fireEvent.click(await screen.findByRole('option', { name: 'Word processor' }));
  await screen.findByRole('button', { name: '移除技能 Word processor' });
}

function runtimeModeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mode-fast',
    revision: 'r1',
    name: '快速模式',
    summary: '低延迟执行机制',
    mechanism: { name: 'fast', idea: '以速度优先' },
    packageName: 'runtime-fast',
    group: 'standard',
    available: true,
    reasonCode: '',
    reason: '',
    ...overrides
  };
}

function runtimeModeCatalog(items: unknown[]) {
  return { revision: 'cat1', defaultId: 'mode-fast', items };
}

describe('unified session composer', () => {
  it.each([
    { account: 'Web', local: false, scope: 'new' },
    { account: 'local owner', local: true, scope: 'new' },
    { account: 'Web', local: false, scope: 'project:p1' }
  ] as const)('shows context statistics for a $account draft in $scope', ({ local, scope }) => {
    auth.local = local;
    renderWithProps(hookWith(okSubmit()), { scope });
    expect(screen.getByRole('button', { name: '上下文统计' })).toBeTruthy();
  });

  it('selects a Cordis plugin for default and published Agents through the same session grant', async () => {
    command.mockReset().mockResolvedValue({ entries: [] });
    get.mockResolvedValue({
      items: [
        {
          id: 'office',
          name: 'Office',
          at: true,
          selectable: true,
          selection: {
            cordis: { sourceNamespace: 'bundled', packageKey: 'office' },
            operations: ['create', 'inspect']
          },
          abilities: [
            { id: 'create', pendingTitle: '创建文档' },
            { id: 'inspect', pendingTitle: '检查文档' }
          ]
        }
      ]
    });
    const submit = okSubmit();
    const view = renderWithProps(hookWith(submit), {});
    fireEvent.click(screen.getByRole('button', { name: 'edit-plugins' }));
    fireEvent.click(await screen.findByRole('button', { name: '加入组合 Office' }));
    fireEvent.click(screen.getByRole('button', { name: '保存组合' }));
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith('/api/v1/session-plugins/compose', expect.anything())
    );
    await waitFor(() => expect(screen.getByTestId('plugin-count').textContent).toBe('1'));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '创建 Word 文档' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({
          plugins: [
            {
              cordis: { sourceNamespace: 'bundled', packageKey: 'office' },
              operations: ['create', 'inspect']
            }
          ]
        })
      )
    );
    view.rerenderWith({ agentId: 'published-agent' });
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '使用已发布智能体' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentId: 'published-agent',
        plugins: [
          {
            cordis: { sourceNamespace: 'bundled', packageKey: 'office' },
            operations: ['create', 'inspect']
          }
        ]
      })
    );
    fireEvent.click(screen.getByRole('button', { name: 'edit-plugins' }));
    fireEvent.click(await screen.findByRole('button', { name: '移除 Office' }));
    fireEvent.click(screen.getByRole('button', { name: '保存组合' }));
  });
  it('sends once through the one-shot admission and clears only on acceptance', async () => {
    get.mockResolvedValue({ items: [] });
    const submit = vi.fn().mockResolvedValue({ ok: true, sessionId: 's1' });
    renderComposer(hookWith(submit, { status: 'idle' }));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '开始整理' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({ text: '开始整理' });
    await waitFor(() =>
      expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe('')
    );
  });

  it('shows the first message once while pending and restores its draft if refused', async () => {
    let refuse!: (value: { ok: false; error: string }) => void;
    const session = hookWith(
      vi.fn(
        () =>
          new Promise((resolve) => {
            refuse = resolve;
          })
      )
    );
    const props = {
      showStart: true,
      projectContext: { projectId: null, onChange: vi.fn(), onRestore: vi.fn() }
    };
    const view = renderWithProps(session, props);
    const input = screen.getByLabelText('message') as HTMLTextAreaElement;
    const text = '开始整理';
    fireEvent.change(input, { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(session.submit).toHaveBeenCalledOnce());
    session.pendingFirstMessage = text;
    session.submitting = true;
    view.rerenderWith(props);
    expect(screen.getByText(text)).toBeTruthy();
    const pendingStatus = document.querySelector('.sess-live [role="status"]') as HTMLElement;
    expect(pendingStatus).toBeTruthy();
    expect(pendingStatus.textContent).toBe('正在创建会话');
    expect(pendingStatus.classList.contains('sess-live-label')).toBe(true);
    expect(pendingStatus.parentElement?.getAttribute('aria-busy')).toBe('true');
    expect(pendingStatus.querySelector('.sess-live-dot')).toBeNull();
    expect(document.querySelector('.sess-live > .sess-live-dot')).toBeTruthy();
    expect(input.value).toBe('');
    expect(input.disabled).toBe(true);
    expect(screen.queryByLabelText('项目上下文')).toBeNull();
    expect(localStorage.getItem('keeco.session.draft.user.new')).toBe(text);

    await act(async () => refuse({ ok: false, error: '暂不可用' }));
    session.pendingFirstMessage = undefined;
    session.submitting = false;
    view.rerenderWith(props);
    expect(input.value).toBe(text);
    expect(input.disabled).toBe(false);
    expect(screen.getByRole('alert').textContent).toContain('暂不可用');
    expect(screen.getByLabelText('项目上下文')).toBeTruthy();
  });

  it('hides the submitted mobile draft while it is on the timeline and restores it on refusal', () => {
    viewport.compact = true;
    const session = hookWith(vi.fn(), openSessionState());
    const props = { scope: 'session:s1' as const };
    const view = renderWithProps(session, props);
    const input = screen.getByLabelText('message') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '  手机上的草稿  ' } });
    session.submitting = true;
    session.outgoingMessage = '手机上的草稿';
    view.rerenderWith(props);
    expect(input.value).toBe('');
    session.submitting = false;
    session.outgoingMessage = undefined;
    view.rerenderWith(props);
    expect(input.value).toBe('  手机上的草稿  ');
    expect(input.disabled).toBe(false);
  });

  it('keeps the text for editing when admission refuses', async () => {
    get.mockResolvedValue({ items: [] });
    const submit = vi.fn().mockResolvedValue({ ok: false, error: '模型暂不可用' });
    renderComposer(hookWith(submit));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '稍后重试的内容' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe('稍后重试的内容');
  });

  it('keeps newly typed text when an older send is accepted', async () => {
    get.mockResolvedValue({ items: [] });
    let accept!: (value: { ok: boolean; sessionId: string }) => void;
    const submit = vi.fn(
      () =>
        new Promise((resolve) => {
          accept = resolve;
        })
    );
    renderComposer(hookWith(submit));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '先处理这个' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '接下来补充的内容' } });
    await act(async () => {
      accept({ ok: true, sessionId: 's1' });
    });
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe('接下来补充的内容');
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        executionOptions: {
          approvalMode: 'on_risk',
          modelParameters: {}
        }
      })
    );
  });

  it('refreshes a changed installed plugin and preserves the selected operations', async () => {
    const selection = {
      installationId: 'installed-tools',
      controlVersion: 1,
      operations: ['read']
    };
    const item = {
      id: 'tools',
      name: 'Text tools',
      abilities: [],
      at: true,
      selectable: true,
      selection
    };
    get.mockResolvedValue({ items: [item] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.click(screen.getByRole('button', { name: 'edit-plugins' }));
    fireEvent.click(await screen.findByRole('button', { name: '加入组合 Text tools' }));
    fireEvent.click(screen.getByRole('button', { name: '保存组合' }));
    await waitFor(() => expect(screen.getByTestId('plugin-count').textContent).toBe('1'));
    get.mockResolvedValue({
      items: [
        { ...item, selection: { ...selection, controlVersion: 2, operations: ['read', 'write'] } }
      ]
    });
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '查询资料' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({ plugins: [{ ...selection, controlVersion: 2 }] })
      )
    );
  });
  it('keeps a prefilled plugin skill removable but blocks direct submission', async () => {
    const skill = { ...sealableSkill, storeInstallationId: undefined, userInvocable: false };
    skills.current = [skill];
    const submit = okSubmit();
    renderWithProps(hookWith(submit), {
      prefill: {
        key: 'plugin-skill',
        text: '处理材料',
        skillReference: { skillId: skill.id, revisionId: skill.latestRevisionId, name: skill.name }
      }
    });
    expect(await screen.findByText('「Word processor」不能单独使用，请移除后发送。')).toBeTruthy();
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'send' });
    expect(send.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '移除技能 Word processor' }));
    fireEvent.click(send);
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0].text).toBe('处理材料');
    expect(submit.mock.calls[0]![0]).not.toHaveProperty('skills');
  });

  it('can select and submit a standalone local skill while the store is offline', async () => {
    const skill = { ...sealableSkill, storeInstallationId: undefined };
    skills.current = [skill];
    skills.unavailable = 'published';
    get.mockImplementation(async (path) =>
      path === '/api/v1/skill/installed'
        ? {
            unavailable: ['published'],
            data: [
              {
                name: skill.name,
                state: 'active',
                source: { kind: 'standard', packageKey: 'local-skill-' + 'a'.repeat(32) },
                versions: [
                  {
                    label: '1',
                    selections: [{ skillId: skill.id, revisionId: skill.latestRevisionId }]
                  }
                ]
              }
            ]
          }
        : { items: [] }
    );
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    await selectFirstSkill();
    expect(screen.getByText('部分技能加载失败')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '使用本地技能' } });
    fireEvent.click(screen.getByText('send'));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0].skills).toEqual([
      { skillId: skill.id, revisionId: skill.latestRevisionId }
    ]);
    expect(skillPin).not.toHaveBeenCalled();
  });

  it('offers only sealable skill revisions and sends the selection verbatim', async () => {
    skills.current = [sealableSkill, ...unsealableSkills];
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    await selectFirstSkill();
    expect(skillPin).toHaveBeenCalledWith(sealableSkill.storeInstallationId, { maxSkills: 8 });
    // Only the active, ready, non-revoked skill is offered.
    expect(screen.queryByText('Archived skill')).toBeNull();
    expect(screen.queryByText('Unresolved skill')).toBeNull();
    expect(screen.queryByText('Revoked skill')).toBeNull();
    expect(screen.queryByText('已选 1 项技能')).toBeNull();
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '用技能处理文档' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({
      text: '用技能处理文档',
      kind: 'advance',
      skills: [
        {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000002',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003'
        }
      ]
    });
  });

  it('keeps text and refuses an unavailable picker selection without using a catalog revision', async () => {
    skills.current = [sealableSkill];
    skillPin.mockRejectedValue(new Error('安装已停用'));
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留内容' } });
    fireEvent.click(screen.getByRole('button', { name: 'browse-capabilities' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Word processor' }));
    expect(await screen.findByText('安装已停用')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '移除技能 Word processor' })).toBeNull();
    expect(localStorage.getItem('keeco.session.skills.user.new')).toBeNull();
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留内容');
    expect(submit).not.toHaveBeenCalled();
  });

  it('selects the requested installation when two installations publish the same skill', async () => {
    const second = {
      ...sealableSkill,
      name: 'Enterprise processor',
      storeInstallationId: '019f0000-0000-7000-8000-000000000099',
      enterpriseProvided: true
    };
    skills.current = [sealableSkill, second];
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.click(screen.getByRole('button', { name: 'browse-capabilities' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Enterprise processor' }));
    await waitFor(() =>
      expect(skillPin).toHaveBeenCalledWith(second.storeInstallationId, { maxSkills: 8 })
    );
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '使用所选安装' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({
          skills: [
            {
              skillId: second.id,
              revisionId: second.latestRevisionId,
              storeInstallationId: second.storeInstallationId
            }
          ]
        })
      )
    );
  });

  it('offers a newer skill version without treating the saved pin as invalid', async () => {
    skills.current = [sealableSkill];
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    await selectFirstSkill();
    // The revision moves underneath the saved selection.
    skills.current = [
      { ...sealableSkill, latestRevisionId: '019f0000-0000-7000-8000-000000000004' }
    ];
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '触发重渲染' } });
    expect(await screen.findByText('技能已更新，新任务使用当前安装版本。')).toBeTruthy();
    expect(screen.queryByText('所选技能暂不可用，请检查安装状态或移除后发送')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({
      skills: [
        {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000002',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003'
        }
      ]
    });
  });

  it.each([
    { latestRevisionRevoked: true },
    { latestRevisionStatus: 'needs_resolution' },
    { status: 'archived' }
  ])('warns when the selected skill becomes unavailable: %j', async (change) => {
    skills.current = [sealableSkill];
    get.mockResolvedValue({ items: [] });
    renderComposer(hookWith(okSubmit()));
    await selectFirstSkill();
    skills.current = [{ ...sealableSkill, ...change }];
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留输入' } });
    expect(await screen.findByText('所选技能暂不可用，请检查安装状态或移除后发送')).toBeTruthy();
    expect(screen.queryByText('技能已更新，新任务使用当前安装版本。')).toBeNull();
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留输入');
  });

  it('an App Store 使用 prefill selects the pinned revision without opening the modal', async () => {
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    const view = renderWithProps(hookWith(submit), {
      prefill: {
        key: 1,
        text: '使用该技能整理这份文档',
        skillReference: {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000002',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003',
          name: 'Word processor'
        }
      }
    });
    // The selection landed without any catalog interaction…
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new') ?? 'null')).toEqual([
        {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000002',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003'
        }
      ])
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: '移除技能 Word processor' })).toBeTruthy();
    expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe(
      '使用该技能整理这份文档'
    );
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({
      skills: [
        {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000002',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003'
        }
      ]
    });
    // …and re-launching the same skill switches to the newer revision: one
    // entry per skill, pinned to the revision the hub page selected.
    view.rerenderWith({
      prefill: {
        key: 2,
        text: '',
        skillReference: {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000004',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003',
          name: 'Word processor'
        }
      }
    });
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new') ?? 'null')).toEqual([
        {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000004',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003'
        }
      ])
    );
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '换新版再跑一次' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]![0]).toMatchObject({
      skills: [
        {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000004',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003'
        }
      ]
    });
    fireEvent.click(screen.getByRole('button', { name: '移除技能 Word processor' }));
    expect(screen.queryByRole('button', { name: '移除技能 Word processor' })).toBeNull();
    await waitFor(() => expect(localStorage.getItem('keeco.session.skills.user.new')).toBeNull());
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '移除技能后再发' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    expect(submit.mock.calls[2]![0]).not.toHaveProperty('skills');
  });

  it('keeps the skill selection per scope and restores it on remount', async () => {
    skills.current = [sealableSkill];
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    await selectFirstSkill();
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('keeco.session.skills.user.new') ?? 'null')).toEqual([
        {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000002',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003'
        }
      ])
    );
    // A different scope never sees it.
    cleanup();
    const otherSubmit = okSubmit();
    renderWithProps(hookWith(otherSubmit, openSessionState('other-1')), {
      scope: 'session:other-1'
    });
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '独立会话' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(otherSubmit).toHaveBeenCalledOnce());
    expect(otherSubmit.mock.calls[0]![0]).not.toHaveProperty('skills');
    expect(localStorage.getItem('keeco.session.skills.user.new')).toBeTruthy();
    // Remounting the original scope restores the saved selection.
    cleanup();
    const restoredSubmit = okSubmit();
    renderComposer(hookWith(restoredSubmit));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '恢复技能' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(restoredSubmit).toHaveBeenCalledOnce());
    expect(restoredSubmit.mock.calls[0]![0]).toMatchObject({
      skills: [
        {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000002',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003'
        }
      ]
    });
  });

  it('refuses appended skills on an agent publication and blocks the send', async () => {
    skills.current = [sealableSkill];
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    const view = renderWithProps(hookWith(submit), {});
    await selectFirstSkill();
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '处理' } });
    // The same session view switches to an installed-agent publication.
    view.rerenderWith({ agentId: 'ag-installed1' });
    // The skill group explains the refusal; the selected skill stays removable.
    expect(screen.getByRole('button', { name: '移除技能 Word processor' })).toBeTruthy();
    await waitFor(() =>
      expect(screen.getAllByText('智能体发布自带技能，不能追加技能选择。').length).toBeGreaterThan(
        0
      )
    );
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() =>
      expect(screen.getAllByText('智能体发布自带技能，不能追加技能选择。').length).toBeGreaterThan(
        0
      )
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it('steers plain text while preserving the selected skill for the next turn', async () => {
    skills.current = [sealableSkill];
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit, { liveRun: { id: 'run-live-1' } }));
    expect(screen.queryByText('发送后排入下一轮')).toBeNull();
    await selectFirstSkill();
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '补充当前任务' } });
    // Switch the busy composer into steer mode…
    act(() => setMessageAppendMode('immediate', 'user'));
    expect(screen.queryByText(/补充沿用当前任务的配置/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toEqual({
      text: '补充当前任务',
      attachments: [],
      kind: 'steer'
    });
    // The persistent mode also applies to the next append.
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '再补充一次' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]![0]).toMatchObject({ kind: 'steer' });
    submit.mockClear();
    act(() => setMessageAppendMode('queue', 'user'));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '下一轮使用技能' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({
      // Queueing while the run is live is an explicit queue admission.
      kind: 'queue',
      skills: [
        {
          skillId: '019f0000-0000-7000-8000-000000000001',
          revisionId: '019f0000-0000-7000-8000-000000000002',
          storeInstallationId: '019f0000-0000-7000-8000-000000000003'
        }
      ]
    });
  });

  it('queues a registered Creator command as a new turn even in immediate append mode', async () => {
    const submit = okSubmit();
    renderWithProps(hookWith(submit, { liveRun: { id: 'run-live-1' } }), {
      agentId: 'previously-published-agent',
      commands: [
        {
          id: 'agent-creator',
          command: '/agent-creator',
          name: '创建智能体',
          description: '在会话内创建',
          i18n: {
            defaultLocale: 'zh-CN',
            translations: {
              'zh-CN': { name: '创建智能体', description: '在会话内创建' },
              en: { name: 'Agent Creator' }
            }
          }
        }
      ]
    });
    act(() => setMessageAppendMode('immediate', 'user'));
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '/agent-creator 创建分析助手' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({
      kind: 'advance',
      text: '/agent-creator 创建分析助手'
    });
    expect(submit.mock.calls[0]![0]).not.toHaveProperty('agentId');
  });

  it('pins the in-session runtime mode, persists it, and clears it on reset', async () => {
    runtimeModes.current = runtimeModeCatalog([
      runtimeModeItem(),
      runtimeModeItem({ id: 'mode-slow', name: '稳定模式', available: false, reason: '未安装' })
    ]);
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.click(screen.getByRole('button', { name: 'pick-mode' }));
    expect(screen.getByTestId('runtime-mode-name').textContent).toBe('快速模式');
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '跑起来' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({
      runtimeMode: { id: 'mode-fast', revision: 'r1' }
    });
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem('keeco.session.capabilities.user.new') ?? 'null')
      ).toMatchObject({ runtimeMode: { id: 'mode-fast', revision: 'r1' } })
    );
    // The pin survives a remount… (same submit mock: the reset send is its
    // second call)
    cleanup();
    renderComposer(hookWith(submit));
    await waitFor(() =>
      expect(screen.getByTestId('runtime-mode-name').textContent).toBe('快速模式')
    );
    // …and a reset sends without a runtimeMode key at all.
    fireEvent.click(screen.getByRole('button', { name: 'clear-mode' }));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '再来一次' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect('runtimeMode' in submit.mock.calls[1]![0]).toBe(false);
  });

  it('does not attach next-turn model, tool, knowledge, mode or agent preferences to a steer', async () => {
    command.mockReset().mockResolvedValue({ entries: [] });
    const preferences = {
      modelId: 'model-x',
      knowledgeBaseIds: ['knowledge-next'],
      plugins: [
        { installationId: 'installed-text-tools', controlVersion: 2, operations: ['uppercase'] }
      ],
      executionOptions: {
        approvalMode: 'on_demand',
        modelParameters: { temperature: 0.3 },
        thinkingEffort: 'high'
      },
      runtimeMode: { id: 'mode-fast', revision: 'r1' }
    };
    localStorage.setItem('keeco.session.capabilities.user.new', JSON.stringify(preferences));
    runtimeModes.current = runtimeModeCatalog([runtimeModeItem()]);
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderWithProps(hookWith(submit, { liveRun: { id: 'run-live-1' } }), { agentId: 'agent-next' });
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '仅补充文字' } });
    act(() => setMessageAppendMode('immediate', 'user'));
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toEqual({
      text: '仅补充文字',
      attachments: [],
      kind: 'steer'
    });
    act(() => setMessageAppendMode('queue', 'user'));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '下一轮任务' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(await screen.findByText('所选插件或操作已不可用，请重新选择。')).toBeTruthy();
    expect(submit).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'edit-plugins' }));
    fireEvent.click(await screen.findByRole('button', { name: '移除 不可用插件' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '确认移除 不可用插件？' })).getByRole(
        'button',
        { name: '确认' }
      )
    );
    fireEvent.click(screen.getByRole('button', { name: '保存组合' }));
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith('/api/v1/session-plugins/compose', expect.anything())
    );
    await waitFor(() => expect(screen.getByTestId('plugin-count').textContent).toBe('0'));
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]![0]).toMatchObject({
      plugins: [],
      knowledgeBaseIds: preferences.knowledgeBaseIds,
      runtimeMode: preferences.runtimeMode,
      executionOptions: { approvalMode: 'on_demand' },
      kind: 'queue',
      agentId: 'agent-next'
    });
    expect(submit.mock.calls[1]![0]).not.toHaveProperty('modelId');
    expect(submit.mock.calls[1]![0].executionOptions).toEqual({ approvalMode: 'on_demand' });
  });

  it('keeps explicit resource references when a steer must instead be sent next turn', async () => {
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    const resourceReference = { resourceId: 'resource-one', versionRef: 'v2' };
    renderWithProps(hookWith(submit, { liveRun: { id: 'run-live-1' } }), {
      prefill: { text: '查看这个版本', key: 'reference', resourceReference }
    });
    act(() => setMessageAppendMode('immediate', 'user'));
    // A reference cannot ride an append, so the draft stays a queued send.
    expect(screen.getByTestId('submit-label').textContent).toBe('加入队列');
    expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe('查看这个版本');
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({
      kind: 'advance',
      resourceReferences: [resourceReference]
    });
  });

  it('steers with a ready attachment instead of forcing it to the next turn', async () => {
    localStorage.setItem(
      'keeco.session.attachments.user.new',
      JSON.stringify([
        { fileId: 'att_steer01', name: 'shot.png', mimeType: 'image/png', sizeBytes: 8 }
      ])
    );
    attachmentsApi.get.mockResolvedValue({
      id: 'att_steer01',
      name: 'shot.png',
      mediaType: 'image/png',
      sizeBytes: 8,
      status: 'ready'
    });
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderWithProps(hookWith(submit, { liveRun: { id: 'run-live-1' } }), {});
    expect(await screen.findByText('shot.png:ready')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'send' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '看这张截图' } });
    act(() => setMessageAppendMode('immediate', 'user'));
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({
      text: '看这张截图',
      kind: 'steer',
      attachments: [{ fileId: 'att_steer01' }]
    });
  });

  it('surfaces runtime mode drift but keeps sending the pinned revision', async () => {
    runtimeModes.current = runtimeModeCatalog([runtimeModeItem()]);
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.click(screen.getByRole('button', { name: 'pick-mode' }));
    // The catalog moves to a new revision underneath the saved pin.
    runtimeModes.current = runtimeModeCatalog([runtimeModeItem({ revision: 'r2' })]);
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '触发重渲染' } });
    expect(await screen.findByText('所选执行机制已变更，请重新选择')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({
      runtimeMode: { id: 'mode-fast', revision: 'r1' }
    });
  });

  it('submits only explicit service parameters and clears them when switching models', async () => {
    const profile = {
      revision: 'v1',
      controls: [{ id: 'reasoning.effort', widget: 'select', options: [{ value: 'high' }] }]
    };
    modelCatalog.current = ['default-model', 'second'].map((modelId) => ({
      modelId,
      nativeProtocols: ['openai.chat'],
      sessionProtocol: 'openai.responses',
      sessionParameterProfile: profile
    }));
    updateUserTaskDefaults({ thinking: 'high' });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    const send = async (n: number) => {
      fireEvent.change(screen.getByLabelText('message'), { target: { value: 'message ' + n } });
      fireEvent.click(screen.getByText('send'));
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(n));
      const options = submit.mock.calls[n - 1]![0].executionOptions;
      expect(options).not.toHaveProperty('thinkingEffort');
      return options?.modelParameters;
    };
    expect(await send(1)).toEqual({});
    fireEvent.click(screen.getByText('high-effort'));
    expect(await send(2)).toEqual({ 'reasoning.effort': 'high' });
    fireEvent.click(screen.getByText('second'));
    expect(await send(3)).toEqual({});
    fireEvent.click(screen.getByText('high-effort'));
    expect(await send(4)).toEqual({ 'reasoning.effort': 'high' });
    modelCatalog.current[1] = {
      modelId: 'second',
      upstreamModelId: 'replacement',
      sessionProtocol: 'openai.responses',
      sessionParameterProfile: profile
    };
    expect(await send(5)).toEqual({});
  });

  it('submits current catalog controls and drops a retired preset from a restored draft', async () => {
    modelCatalog.current = [
      {
        modelId: 'model-x',
        nativeProtocols: ['openai.chat'],
        protocolCapabilities: {
          'openai.chat': {
            parameterProfile: {
              revision: 'r1',
              controls: [
                { id: 'reasoning.effort', widget: 'select', options: [{ value: 'low' }] },
                { id: 'execution.speed', widget: 'select', options: [{ value: 'stable' }] },
                { id: 'thinking.budget', widget: 'integer', minimum: 1, maximum: 1000 },
                { id: 'thinking.enabled', widget: 'toggle' }
              ]
            }
          }
        }
      }
    ];
    localStorage.setItem(
      'keeco.session.capabilities.user.new',
      JSON.stringify({
        modelId: 'model-x',
        knowledgeBaseIds: [],
        plugins: [],
        runtimeMode: null,
        executionOptions: {
          approvalMode: 'on_demand',
          preset: 'code-review',
          thinkingEffort: 'high',
          speedPreference: 'fast',
          modelParameters: {
            'reasoning.effort': 'low',
            'execution.speed': 'fast',
            'thinking.budget': 2000,
            'thinking.enabled': 'false',
            'retired.option': 'old'
          }
        }
      })
    );
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    expect(screen.queryByRole('option', { name: '代码审查预设' })).toBeNull();
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '使用当前模型' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0].executionOptions).toEqual({
      approvalMode: 'on_demand',
      modelParameters: { 'reasoning.effort': 'low' }
    });
  });

  it('persists task intent in the shared home composer and submits it independently of model controls', async () => {
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    const view = renderWithProps(hookWith(submit), {});
    fireEvent.click(screen.getByRole('button', { name: 'plan-task' }));
    await waitFor(() => {
      expect(
        JSON.parse(localStorage.getItem('keeco.session.capabilities.user.new') ?? '{}')
          .executionOptions.taskMode
      ).toBe('plan');
    });
    view.unmount();
    renderComposer(hookWith(submit));
    expect(screen.getByTestId('task-mode').textContent).toBe('plan');
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '先整理实施方案' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0].executionOptions).toMatchObject({
      taskMode: 'plan',
      approvalMode: 'on_risk'
    });
  });

  it.each(['new', 'session:s1'] as const)(
    'launches a natural goal from the same composer in %s and restores the goal selection',
    async (scope) => {
      get.mockResolvedValue({ items: [] });
      const submit = okSubmit();
      const state = scope === 'new' ? {} : openSessionState();
      const view = renderWithProps(hookWith(submit, state), { scope });
      fireEvent.click(screen.getByRole('button', { name: 'goal-task' }));
      await waitFor(() => expect(screen.getByTestId('goal-mode').textContent).toBe('goal'));
      expect(screen.getByLabelText('message')).toHaveProperty('placeholder', '写下要达成的目标…');
      await waitFor(() =>
        expect(
          JSON.parse(localStorage.getItem(`keeco.session.capabilities.user.${scope}`) ?? '{}').goal
        ).toBe(true)
      );
      view.unmount();
      renderWithProps(hookWith(submit, state), { scope });
      expect(screen.getByTestId('goal-mode').textContent).toBe('goal');
      fireEvent.change(screen.getByLabelText('message'), { target: { value: '修复并验证项目' } });
      fireEvent.click(screen.getByRole('button', { name: 'send' }));
      await waitFor(() => expect(submit).toHaveBeenCalledOnce());
      expect(submit.mock.calls[0]![0]).toMatchObject({
        kind: 'advance',
        text: '/goal 修复并验证项目',
        executionOptions: { taskMode: 'execute', approvalMode: 'on_risk' }
      });
      expect(submit.mock.calls[0]![0]).not.toHaveProperty('goal');
      await waitFor(() => expect(screen.getByTestId('goal-mode').textContent).toBe('single'));
      expect(loadSessionCapabilities('user', scope).goal).toBeUndefined();
    }
  );

  it('keeps a goal selection without text and turns it back into an ordinary turn', async () => {
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.click(screen.getByRole('button', { name: 'goal-task' }));
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(await screen.findByText('请写下要达成的目标。')).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'plan-task' }));
    await waitFor(() => expect(screen.getByTestId('goal-mode').textContent).toBe('single'));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '先梳理依赖' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({ text: '先梳理依赖', kind: 'advance' });
  });

  it('starts a goal from a typed /goal command in the execution mode', async () => {
    const submit = okSubmit();
    renderWithProps(hookWith(submit), {});
    fireEvent.click(screen.getByRole('button', { name: 'plan-task' }));
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '/goal 完成登录页并通过自测' }
    });
    expect(screen.getByTestId('goal-mode').textContent).toBe('goal');
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({
      text: '/goal 完成登录页并通过自测',
      kind: 'advance',
      executionOptions: { taskMode: 'execute' }
    });
    expect(submit.mock.calls[0]![0]).not.toHaveProperty('goal');
    expect(screen.getByTestId('goal-mode').textContent).toBe('single');
  });

  it.each([
    ['/plan', 'plan'],
    ['/ask', 'ask'],
    ['/execute', 'execute']
  ] as const)(
    'routes a typed %s command to its task mode and keeps that mode for the next turn',
    async (command, mode) => {
      get.mockResolvedValue({ items: [] });
      const submit = okSubmit();
      renderComposer(hookWith(submit));
      fireEvent.change(screen.getByLabelText('message'), {
        target: { value: `${command} 梳理登录流程` }
      });
      expect(screen.getByTestId('task-mode').textContent).toBe(mode);
      fireEvent.click(screen.getByRole('button', { name: 'send' }));
      await waitFor(() => expect(submit).toHaveBeenCalledOnce());
      expect(submit.mock.calls[0]![0]).toMatchObject({
        text: `${command} 梳理登录流程`,
        kind: 'advance',
        executionOptions: { taskMode: mode, approvalMode: 'on_risk' }
      });
      expect(screen.getByTestId('task-mode').textContent).toBe(mode);
    }
  );

  it('sends a typed /ask command in ask mode even after a plan turn', async () => {
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '/plan 梳理登录流程' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '/ask 登录页现在是怎么实现的' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]![0]).toMatchObject({
      text: '/ask 登录页现在是怎么实现的',
      executionOptions: { taskMode: 'ask' }
    });
    expect(screen.getByTestId('task-mode').textContent).toBe('ask');
  });

  it('queues a typed task command as the next turn instead of steering the running one', async () => {
    const submit = okSubmit();
    renderComposer(hookWith(submit, { liveRun: { id: 'run-live-1' } }));
    act(() => setMessageAppendMode('immediate', 'user'));
    expect(screen.getByLabelText('message')).toHaveProperty(
      'placeholder',
      '继续输入以追加到当前任务'
    );
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '/plan 改为先梳理依赖' }
    });
    expect(screen.getByLabelText('message')).toHaveProperty(
      'placeholder',
      '继续输入以排队后续修改'
    );
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({
      text: '/plan 改为先梳理依赖',
      kind: 'advance',
      executionOptions: { taskMode: 'plan' }
    });
  });

  it('rewrites a typed command when the task menu chooses another mode', async () => {
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '/plan 梳理登录流程' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'plan-task' }));
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
      '/plan 梳理登录流程'
    );
    fireEvent.click(screen.getByRole('button', { name: 'goal-task' }));
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
      '/goal 梳理登录流程'
    );
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({
      text: '/goal 梳理登录流程',
      executionOptions: { taskMode: 'execute' }
    });
  });

  it.each([
    ['/goal pause', 'active', 'paused', '没有正在推进的目标。'],
    ['/goal resume', 'paused', 'active', '没有已暂停的目标。'],
    ['/goal clear', 'active', 'stopped', '没有可停止的目标。']
  ] as const)(
    'applies %s to the matching goals without sending a message',
    async (text, status, next, emptyNotice) => {
      const submit = okSubmit();
      goalApi.list.mockResolvedValue({
        goals: [
          { id: 'goal-live', status, revision: 3 },
          { id: 'goal-done', status: 'complete', revision: 9 }
        ]
      });
      const session = hookWith(submit, {
        session: {
          id: 's1',
          lifecycle: 'open',
          revision: 0,
          controlRevision: 0,
          policyRevision: 0
        },
        role: 'owner'
      });
      renderWithProps(session, { scope: 'session:s1' });
      fireEvent.change(screen.getByLabelText('message'), { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: 'send' }));
      await waitFor(() => expect(goalApi.control).toHaveBeenCalledOnce());
      expect(goalApi.control).toHaveBeenCalledWith('s1', 'goal-live', {
        expectedRevision: 3,
        status: next
      });
      expect(submit).not.toHaveBeenCalled();
      await waitFor(() =>
        expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('')
      );
      expect(session.refresh).toHaveBeenCalled();

      goalApi.control.mockClear();
      goalApi.list.mockResolvedValue({
        goals: [{ id: 'goal-done', status: 'complete', revision: 9 }]
      });
      fireEvent.change(screen.getByLabelText('message'), { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: 'send' }));
      expect(await screen.findByText(emptyNotice)).toBeTruthy();
      expect(goalApi.control).not.toHaveBeenCalled();
      expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(text);
    }
  );

  const handoffNotice = (mode: 'plan' | 'execute' | 'goal', task: string) => ({
    itemId: 'notice-handoff-1',
    sessionId: 's1',
    kind: 'notice',
    parentItemId: null,
    revision: 0,
    throughCursor: 'c1',
    audience: 'members',
    payload: { kind: 'task-handoff', mode, task, runId: 'run-1', inputSeq: 3 }
  });
  const switchNotice = /当前任务结束后切换为「计划」，现在发送的消息会排到它之后。/;

  it.each([
    ['plan', '助手建议先制定方案', '制定方案', '先梳理登录流程的依赖', 'plan'],
    ['execute', '助手建议开始执行', '开始执行', '给登录流程补上测试', 'execute'],
    ['goal', '助手建议设为目标', '设为目标', '让登录流程的测试全部通过', 'execute']
  ] as const)(
    'sends an adopted %s proposal as the command the person would have typed',
    async (mode, label, adopt, task, taskMode) => {
      get.mockResolvedValue({ items: [] });
      const submit = okSubmit();
      renderComposer(
        hookWith(submit, { items: { 'notice-handoff-1': handoffNotice(mode, task) } })
      );
      expect(screen.getByText(label)).toBeTruthy();
      expect(screen.getByText(task)).toBeTruthy();
      expect(submit).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: adopt }));
      await waitFor(() => expect(submit).toHaveBeenCalledOnce());
      expect(submit.mock.calls[0]![0]).toMatchObject({
        text: `/${mode} ${task}`,
        kind: 'advance',
        executionOptions: expect.objectContaining({ taskMode })
      });
      expect(submit.mock.calls[0]![0]).not.toHaveProperty('goal');
    }
  );

  it('keeps an unsent draft when a proposal is adopted', async () => {
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(
      hookWith(submit, {
        items: { 'notice-handoff-1': handoffNotice('plan', '先梳理登录流程的依赖') }
      })
    );
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '我还没有写完的话' } });
    fireEvent.click(screen.getByRole('button', { name: '制定方案' }));
    expect(
      await screen.findByText('输入框还有未发送的内容，请先发送或清空，再采用建议。')
    ).toBeTruthy();
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
      '我还没有写完的话'
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it('drops a proposal the person declines', () => {
    const submit = okSubmit();
    renderComposer(
      hookWith(submit, {
        items: { 'notice-handoff-1': handoffNotice('goal', '让登录流程的测试全部通过') }
      })
    );
    fireEvent.click(screen.getByRole('button', { name: '暂不' }));
    expect(screen.queryByText('助手建议设为目标')).toBeNull();
    expect(screen.queryByRole('button', { name: '设为目标' })).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it('drops a proposal that the person has answered with a later message', () => {
    const submit = okSubmit();
    renderComposer(
      hookWith(submit, {
        items: { 'notice-handoff-1': handoffNotice('goal', '让登录流程的测试全部通过') },
        inputs: [
          {
            id: 'm1',
            inputSeq: 4,
            kind: 'advance',
            status: 'attached',
            targetRunId: null,
            claim: null,
            blockedReason: null,
            createdAt: '2026-11-25T00:00:00.000Z'
          }
        ]
      })
    );
    expect(screen.queryByText('助手建议设为目标')).toBeNull();
  });

  it('keeps a proposal visible with its reason while the session cannot send', () => {
    const submit = okSubmit();
    renderWithProps(
      hookWith(submit, {
        items: { 'notice-handoff-1': handoffNotice('execute', '给登录流程补上测试') }
      }),
      { locked: true }
    );
    expect(screen.getByText('助手建议开始执行')).toBeTruthy();
    const adopt = screen.getByRole('button', { name: '开始执行' }) as HTMLButtonElement;
    expect(adopt.disabled).toBe(true);
    expect(adopt.getAttribute('title')).toBe('当前会话不可发送。');
    fireEvent.click(adopt);
    expect(submit).not.toHaveBeenCalled();
  });

  it('carries the plan mode into a plain message of the next turn', async () => {
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '/plan 梳理登录流程' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/当前任务结束后切换为/)).toBeNull();
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '再补充离线登录的情况' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]![0]).toMatchObject({
      text: '再补充离线登录的情况',
      kind: 'advance',
      executionOptions: { taskMode: 'plan' }
    });
  });

  it('follows the mode of the latest turn when the person has not chosen one', async () => {
    const submit = okSubmit();
    renderWithProps(
      hookWith(submit, {
        session: {
          id: 's1',
          lifecycle: 'open',
          revision: 0,
          controlRevision: 0,
          policyRevision: 0,
          lastTaskMode: 'ask'
        },
        role: 'owner'
      }),
      { scope: 'session:s1' }
    );
    expect(screen.getByTestId('task-mode').textContent).toBe('ask');
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '登录页现在是怎么实现的' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({
      text: '登录页现在是怎么实现的',
      kind: 'advance',
      executionOptions: { taskMode: 'ask' }
    });
  });

  it('queues a plain message as the next turn in the mode chosen during a running turn', async () => {
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit, { liveRun: { id: 'run-live-1' } }));
    act(() => setMessageAppendMode('immediate', 'user'));
    expect(screen.getByLabelText('message')).toHaveProperty(
      'placeholder',
      '继续输入以追加到当前任务'
    );
    fireEvent.click(screen.getByRole('button', { name: 'plan-task' }));
    expect(await screen.findByText(switchNotice)).toBeTruthy();
    expect(screen.getByLabelText('message')).toHaveProperty(
      'placeholder',
      '继续输入以排队后续修改'
    );
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '顺带梳理依赖' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({
      text: '顺带梳理依赖',
      kind: 'advance',
      executionOptions: { taskMode: 'plan' }
    });
  });

  it('returns to steering the running turn when the switch is cancelled', async () => {
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit, { liveRun: { id: 'run-live-1' } }));
    act(() => setMessageAppendMode('immediate', 'user'));
    fireEvent.click(screen.getByRole('button', { name: 'plan-task' }));
    expect(await screen.findByText(switchNotice)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByText(switchNotice)).toBeNull();
    expect(screen.getByTestId('task-mode').textContent).toBe('execute');
    expect(screen.getByLabelText('message')).toHaveProperty(
      'placeholder',
      '继续输入以追加到当前任务'
    );
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '先看第二步' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({ text: '先看第二步', kind: 'steer' });
    expect(submit.mock.calls[0]![0]).not.toHaveProperty('executionOptions');
  });

  it("clears the switch when the person chooses the running turn's mode again", async () => {
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit, { liveRun: { id: 'run-live-1' } }));
    act(() => setMessageAppendMode('immediate', 'user'));
    fireEvent.click(screen.getByRole('button', { name: 'plan-task' }));
    expect(await screen.findByText(switchNotice)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'execute-task' }));
    expect(screen.queryByText(switchNotice)).toBeNull();
    expect(screen.getByLabelText('message')).toHaveProperty(
      'placeholder',
      '继续输入以追加到当前任务'
    );
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '先看第二步' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({ text: '先看第二步', kind: 'steer' });
  });

  it('forgets the switch once the running turn is over', async () => {
    get.mockResolvedValue({ items: [] });
    const session = hookWith(okSubmit(), { liveRun: { id: 'run-live-1' } });
    const view = renderWithProps(session, {});
    act(() => setMessageAppendMode('immediate', 'user'));
    fireEvent.click(screen.getByRole('button', { name: 'plan-task' }));
    expect(await screen.findByText(switchNotice)).toBeTruthy();
    Object.assign(session, { state: { ...session.state, liveRun: null } });
    view.rerenderWith({});
    await waitFor(() => expect(screen.queryByText(switchNotice)).toBeNull());
    expect(screen.getByTestId('task-mode').textContent).toBe('plan');
  });

  it('clears the switch when the person starts a goal instead', async () => {
    const submit = okSubmit();
    renderComposer(hookWith(submit, { liveRun: { id: 'run-live-1' } }));
    act(() => setMessageAppendMode('immediate', 'user'));
    fireEvent.click(screen.getByRole('button', { name: 'plan-task' }));
    expect(await screen.findByText(switchNotice)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'goal-task' }));
    expect(screen.queryByText(switchNotice)).toBeNull();
    expect(screen.getByLabelText('message')).toHaveProperty('placeholder', '写下要达成的目标…');
  });

  it('executes the reviewed proposal through the shared composer with current approval settings', async () => {
    get.mockResolvedValue({ items: [] });
    const reference = {
      sourceInputId: 'input-plan',
      runId: 'run-plan',
      digest: 'a'.repeat(64),
      projectId: null,
      nextInputSeq: 2,
      controlRevision: 0,
      policyRevision: 0
    };
    planApi.mockResolvedValue({
      plan: { reference, objective: '修正答案', markdown: '读取文件，实施修正，验证结果。' }
    });
    const submit = okSubmit();
    const state = {
      session: { id: 's1', lifecycle: 'open', revision: 0, controlRevision: 0, policyRevision: 0 },
      role: 'owner',
      inputs: [
        { id: 'input-plan', inputSeq: 1, kind: 'advance', taskMode: 'plan', status: 'processed' }
      ]
    };
    renderWithProps(hookWith(submit, state), { scope: 'session:s1' });
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '留给下一轮的笔记' } });
    fireEvent.click(await screen.findByRole('button', { name: '审阅实施方案' }));
    fireEvent.click(screen.getByRole('button', { name: '按此方案执行' }));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![0]).toMatchObject({
      reviewedPlan: reference,
      kind: 'advance',
      executionOptions: { taskMode: 'execute', approvalMode: 'on_risk' }
    });
    await waitFor(() => expect(screen.getByTestId('task-mode').textContent).toBe('execute'));
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
      '留给下一轮的笔记'
    );
    expect(submit.mock.calls[0]![0].text).not.toContain('留给下一轮的笔记');
  });

  const retryingRun = {
    ...openSessionState(),
    connection: 'live',
    liveRun: { runId: 'run-1', status: 'running' },
    previews: {
      'model-retry:run-1:attempt-1': {
        runId: 'run-1',
        attemptId: 'attempt-1',
        streamEpoch: 'attempt-1',
        chunks: {},
        modelRetry: {
          progress: { attempt: 4, maxRetries: 10, reason: 'provider_service_unavailable' },
          chunkIndex: 3
        }
      }
    }
  };

  it('changes the retrying model without stopping, resubmitting or clearing the draft', async () => {
    auth.local = true;
    modelCatalog.current = [{ modelId: 'default-model' }, { modelId: 'other' }];
    const session = hookWith(okSubmit(), retryingRun);
    const scope = 'session:s1';
    command.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ modelId: 'other' });
    renderWithProps(session, { scope });
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '留给下一轮' } });
    fireEvent.click(screen.getByText('default-model'));
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('other'));
    const alert = await screen.findByText('未能确认当前任务的模型切换，请重新选择模型。');
    expect(loadSessionCapabilities('user', scope).modelId).toBe('default-model');
    fireEvent.click(screen.getByText('other'));
    await waitFor(() => expect(loadSessionCapabilities('user', scope).modelId).toBe('other'));
    expect(command).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenLastCalledWith('/api/v1/runs/run-1/retry-model', {
      sessionId: 's1',
      attemptId: 'attempt-1',
      modelId: 'other'
    });
    expect(alert.isConnected).toBe(false);
    expect(screen.getByLabelText('message')).toHaveProperty('value', '留给下一轮');
    expect(session.stop).not.toHaveBeenCalled();
    expect(session.submit).not.toHaveBeenCalled();
  });

  it('ignores a late model switch and a retry preview belonging to the previous task', async () => {
    modelCatalog.current = [{ modelId: 'other' }, { modelId: 'next' }];
    const session = hookWith(okSubmit(), retryingRun);
    const scope = 'session:s1';
    let finish!: (value: unknown) => void;
    command.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const view = renderWithProps(session, { scope });
    fireEvent.click(screen.getByText('other'));
    fireEvent.click(screen.getByText('other'));
    session.state = { ...session.state, liveRun: { runId: 'run-2' } };
    view.rerenderWith({ scope });
    fireEvent.click(screen.getByText('next'));
    await act(async () => finish({ modelId: 'other' }));
    expect(command).toHaveBeenCalledOnce();
    expect(loadSessionCapabilities('user', scope).modelId).toBe('next');
  });

  it('persists active-run permissions before updating the selector and does not submit a new message', async () => {
    let resolve!: (value: unknown) => void;
    permissionApi.change.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
    const submit = okSubmit();
    renderComposer(hookWith(submit, { liveRun: { id: 'run-live-1' } }));
    await waitFor(() => expect(permissionApi.get).toHaveBeenCalledWith('run-live-1'));
    fireEvent.click(screen.getByRole('button', { name: 'full-access' }));
    await waitFor(() =>
      expect(permissionApi.change).toHaveBeenCalledWith('run-live-1', 'full_access', 0)
    );
    expect(screen.getByTestId('permission-mode').textContent).toBe('on_demand');
    expect(
      (screen.getByRole('button', { name: 'full-access' }) as HTMLButtonElement).disabled
    ).toBe(true);
    resolve({ mode: 'full_access', revision: 1 });
    await waitFor(() =>
      expect(screen.getByTestId('permission-mode').textContent).toBe('full_access')
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it('does not let a delayed initial read overwrite an acknowledged permission change', async () => {
    let finishRead!: (value: unknown) => void;
    permissionApi.get.mockReturnValueOnce(
      new Promise((done) => {
        finishRead = done;
      })
    );
    renderComposer(hookWith(okSubmit(), { liveRun: { id: 'run-live-1' } }));
    await waitFor(() => expect(permissionApi.get).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'full-access' }));
    await waitFor(() =>
      expect(screen.getByTestId('permission-mode').textContent).toBe('full_access')
    );
    await act(async () => {
      finishRead({ mode: 'on_demand', revision: 0 });
    });
    expect(screen.getByTestId('permission-mode').textContent).toBe('full_access');
  });

  it('recovers authoritative permission after an ambiguous response instead of pretending the switch succeeded', async () => {
    permissionApi.change.mockRejectedValueOnce(new Error('offline'));
    const submit = okSubmit();
    renderComposer(hookWith(submit, { liveRun: { id: 'run-live-1' } }));
    await waitFor(() => expect(permissionApi.get).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'full-access' }));
    await waitFor(() => expect(permissionApi.get).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('permission-mode').textContent).toBe('on_demand');
    expect(submit).not.toHaveBeenCalled();
  });

  it('restores capability drafts after a reload without inventing state', async () => {
    const text = '请将 @Text tools 替换为工具名称';
    localStorage.setItem('keeco.session.draft.user.new', text);
    localStorage.setItem(
      'keeco.session.capabilities.user.new',
      JSON.stringify({
        modelId: 'model-x',
        knowledgeBaseIds: [],
        plugins: [
          { installationId: 'installed-text-tools', controlVersion: 2, operations: ['uppercase'] }
        ],
        executionOptions: { approvalMode: 'full_access' },
        runtimeMode: { id: 'mode-fast', revision: 'r1' }
      })
    );
    runtimeModes.current = runtimeModeCatalog([runtimeModeItem()]);
    get.mockResolvedValue({
      items: [
        {
          id: 'installed-text-tools',
          name: 'Text tools',
          selectable: true,
          installationHandle: 'installed-text-tools',
          installationControlVersion: 2,
          selection: {
            installationId: 'installed-text-tools',
            controlVersion: 2,
            operations: ['uppercase']
          },
          abilities: [{ id: 'uppercase' }]
        }
      ]
    });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    await waitFor(() =>
      expect(screen.getByTestId('runtime-mode-name').textContent).toBe('快速模式')
    );
    await waitFor(() =>
      expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe(text)
    );
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toMatchObject({
      text,
      modelId: 'model-x',
      plugins: [
        { installationId: 'installed-text-tools', controlVersion: 2, operations: ['uppercase'] }
      ],
      executionOptions: expect.objectContaining({ approvalMode: 'full_access' }),
      runtimeMode: { id: 'mode-fast', revision: 'r1' }
    });
  });

  it('restores uploaded attachments by re-fetching the real server views', async () => {
    localStorage.setItem(
      'keeco.session.attachments.user.new',
      JSON.stringify([
        { fileId: 'att_00000001', name: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 12 }
      ])
    );
    attachmentsApi.get.mockResolvedValue({
      id: 'att_00000001',
      name: 'a.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 12,
      status: 'ready'
    });
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    expect(await screen.findByText('a.pdf:ready')).toBeTruthy();
    expect(attachmentsApi.get).toHaveBeenCalledWith('att_00000001');
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '带上附件' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0].attachments).toEqual([
      { fileId: 'att_00000001', name: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 12 }
    ]);
  });

  it('persists an uploaded pending file before parsing completes and restores it after reload', async () => {
    const attachment = {
      id: 'att_pending01',
      name: 'pending.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 12,
      status: 'pending'
    };
    attachmentsApi.upload.mockResolvedValue(attachment);
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    // A page reload discards the old document's pending parse poll.
    vi.useFakeTimers();
    try {
      renderComposer(hookWith(submit));
      await act(async () => {
        fireEvent.change(screen.getByLabelText('upload'), {
          target: { files: [new File(['test'], 'pending.pdf', { type: 'application/pdf' })] }
        });
      });
      expect(
        JSON.parse(localStorage.getItem('keeco.session.attachments.user.new') ?? '[]')
      ).toEqual([
        { fileId: 'att_pending01', name: 'pending.pdf', mimeType: 'application/pdf', sizeBytes: 12 }
      ]);
      fireEvent.change(screen.getByLabelText('message'), { target: { value: '等待解析' } });
      fireEvent.click(screen.getByRole('button', { name: 'send' }));
      expect(submit).not.toHaveBeenCalled();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
    attachmentsApi.get.mockResolvedValue({ ...attachment, status: 'ready' });
    renderComposer(hookWith(submit));
    expect(await screen.findByText('pending.pdf:ready')).toBeTruthy();
    expect(attachmentsApi.get).toHaveBeenCalledWith('att_pending01');
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0].attachments).toEqual([
      { fileId: 'att_pending01', name: 'pending.pdf', mimeType: 'application/pdf', sizeBytes: 12 }
    ]);
  });

  it('adds a whiteboard visual reference once through the existing attachment flow without sending', async () => {
    attachmentsApi.upload.mockResolvedValue({
      id: '0199a8ee-1111-7000-8000-000000000001',
      name: '选区.png',
      mediaType: 'image/png',
      sizeBytes: 4,
      status: 'ready'
    });
    const submit = okSubmit();
    const props = {
      prefill: {
        key: 'whiteboard-selection',
        text: '请参考所选白板',
        files: [new File(['test'], '选区.png', { type: 'image/png' })]
      }
    };
    const view = renderWithProps(hookWith(submit), props);
    await waitFor(() => expect(attachmentsApi.upload).toHaveBeenCalledTimes(1));
    expect(submit).not.toHaveBeenCalled();
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toContain(
      '请参考所选白板'
    );
    view.rerenderWith(props);
    await waitFor(() => expect(attachmentsApi.upload).toHaveBeenCalledTimes(1));
  });

  it('marks unrestorable attachments as errors and blocks the send', async () => {
    localStorage.setItem(
      'keeco.session.attachments.user.new',
      JSON.stringify([
        { fileId: 'att_gone01', name: 'gone.txt', mimeType: 'text/plain', sizeBytes: 3 }
      ])
    );
    attachmentsApi.get.mockRejectedValue(new Error('404'));
    get.mockResolvedValue({ items: [] });
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    expect(await screen.findByText('gone.txt:error')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '附件没了' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    expect(await screen.findByText('请先处理未就绪的附件。')).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  });
});

function DocumentLauncher() {
  const { openOfficePreview, setOfficeCollaborationId } = useOfficePreview();
  useEffect(() => {
    setOfficeCollaborationId('user:document:doc');
  }, [setOfficeCollaborationId]);
  return (
    <button onClick={() => openOfficePreview({ documentId: 'doc', name: '报告.docx' })}>
      打开协作文档
    </button>
  );
}
function renderDocumentComposer(
  session: UseSessionViewResult,
  props: Pick<React.ComponentProps<typeof SessionComposerAdapter>, 'prefill' | 'freshStartKey'> = {}
) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <OfficePreviewProvider>
            <OfficeComposerIntegrationProvider>
              <DocumentLauncher />
              <OfficePreviewDock />
              <SessionComposerAdapter scope="new" session={session} {...props} />
            </OfficeComposerIntegrationProvider>
          </OfficePreviewProvider>
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
}
it('runs independent composer integrations in order and rolls back only completed work', async () => {
  const events: string[] = [];
  const submit = okSubmit();
  const stage = vi.fn().mockRejectedValueOnce(new Error('未能保存')).mockResolvedValue(undefined);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <SessionComposerIntegrationProvider
            integration={({ children, input }) =>
              children({
                pluginId: 'first',
                renderControls: () => (
                  <button onClick={() => input.current?.append('报告')}>插入标题</button>
                ),
                beforeSubmit: async () => {
                  events.push('prepare');
                },
                rollback: () => events.push('rollback'),
                accepted: () => events.push('done')
              })
            }
          >
            <SessionComposerIntegrationProvider
              integration={({ children }) =>
                children({
                  pluginId: 'second',
                  beforeSubmit: stage,
                  rollback: () => events.push('unexpected')
                })
              }
            >
              <SessionComposerAdapter scope="new" session={hookWith(submit)} />
            </SessionComposerIntegrationProvider>
          </SessionComposerIntegrationProvider>
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByText('插入标题'));
  fireEvent.click(screen.getByText('send'));
  await screen.findByText('未能保存');
  expect(submit).not.toHaveBeenCalled();
  expect(events).toEqual(['prepare', 'rollback']);
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(events).toEqual(['prepare', 'rollback', 'prepare', 'done']));
  expect(submit.mock.calls[0]?.[0].text).toBe('报告');
});

function templatePrefill(name: string, accountId = 'user') {
  const { pluginDraft, launchPrompt } = templateSessionState(
    { templateId: 'weekly', revisionId: 'revision-2', name, format: 'docx' },
    { id: 'membership', accountId, name: '', email: '', roles: [], passwordChangeRequired: false },
    `请整理${name}。`
  );
  return { key: name, oncePerNavigation: true, text: launchPrompt, pluginDraft };
}

it('replaces only the previous template prompt and removes it without losing the unsent draft', async () => {
  const submit = okSubmit();
  localStorage.setItem('keeco.session.draft.user.new', '我写的内容');
  const view = renderDocumentComposer(hookWith(submit), { prefill: templatePrefill('周报') });
  expect(await screen.findByText('模板 · 周报')).toBeTruthy();
  expect(screen.queryByText('修改起草设置')).toBeNull();
  view.unmount();
  renderDocumentComposer(hookWith(submit), { prefill: templatePrefill('月报') });
  expect(await screen.findByText('模板 · 月报')).toBeTruthy();
  expect(screen.getByLabelText('message')).toHaveProperty('value', '我写的内容\n请整理月报。');
  fireEvent.change(screen.getByLabelText('message'), {
    target: { value: '我写的内容\n请整理月报。\n补充说明' }
  });
  fireEvent.click(screen.getByLabelText('移除模板'));
  expect(screen.queryByLabelText('起草文档')).toBeNull();
  expect(screen.getByLabelText('message')).toHaveProperty('value', '我写的内容\n补充说明');
  expect(localStorage.getItem('keeco.session.material-draft.user.new')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]?.[0]).not.toHaveProperty('documentReferences');
});

it('starts an ordinary new conversation without replaying the template or its prompt', async () => {
  const session = hookWith(okSubmit());
  const prefill = templatePrefill('周报');
  const first = renderDocumentComposer(session, { prefill });
  expect(await screen.findByText('模板 · 周报')).toBeTruthy();
  first.unmount();
  const fresh = renderDocumentComposer(session, { freshStartKey: 'fresh' });
  await waitFor(() => expect(screen.queryByLabelText('起草文档')).toBeNull());
  fresh.unmount();
  renderDocumentComposer(session, { prefill });
  expect(screen.queryByLabelText('起草文档')).toBeNull();
  expect(screen.getByLabelText('message')).toHaveProperty('value', '');
});

it('refuses a template and its prompt from another account', async () => {
  renderDocumentComposer(hookWith(okSubmit()), { prefill: templatePrefill('月报', 'other') });
  await screen.findByText('请重新选择资料和模板。');
  expect(screen.queryByLabelText('起草文档')).toBeNull();
  expect(screen.getByLabelText('message')).toHaveProperty('value', '');
});

it('creates a pinned template only on send and clears it on admission', async () => {
  const submit = okSubmit();
  const create = vi.spyOn(office, 'invokeOffice').mockResolvedValue({
    documentId: 'report',
    digest: 'a'.repeat(64),
    version: 1,
    format: 'docx'
  });
  try {
    renderDocumentComposer(hookWith(submit), { prefill: templatePrefill('周报') });
    expect(await screen.findByText('模板 · 周报')).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '请重点说明进展' } });
    fireEvent.click(screen.getByText('send'));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]?.slice(0, 2)).toEqual([
      'create',
      {
        title: '周报',
        format: 'docx',
        template: { templateId: 'weekly', revisionId: 'revision-2' }
      }
    ]);
    expect(submit.mock.calls[0]?.[0]).toMatchObject({
      text: '请重点说明进展',
      documentReferences: [{ intent: 'edit', selection: { documentId: 'report' } }]
    });
    expect(screen.queryByLabelText('起草文档')).toBeNull();
    expect(screen.getByLabelText('message')).toHaveProperty('value', '');
    expect(localStorage.getItem('keeco.session.material-draft.user.new')).toBeNull();
  } finally {
    create.mockRestore();
  }
});

it.each(['user', 'another'])(
  'validates the owner of a restored template draft (%s)',
  async (owner) => {
    localStorage.setItem(
      'keeco.session.material-draft.user.new',
      JSON.stringify({
        owner,
        key: 'draft-key',
        title: '巡检报告',
        template: { templateId: 'report', revisionId: 'version-2', name: '周报', format: 'docx' },
        sources: []
      })
    );
    renderDocumentComposer(hookWith(okSubmit()));
    if (owner !== 'user') {
      expect(screen.queryByLabelText('起草文档')).toBeNull();
      return;
    }
    await screen.findByLabelText('起草文档');
    fireEvent.click(screen.getByText('取消起草'));
    expect(localStorage.getItem('keeco.session.material-draft.user.new')).toBeNull();
  }
);

it('submits the actual selected document baseline and preserves it on refused admission', async () => {
  const submit = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: '文档版本已更新' })
    .mockResolvedValue({ ok: true });
  renderDocumentComposer(hookWith(submit));
  fireEvent.click(screen.getByText('打开协作文档'));
  fireEvent.click(await screen.findByText('引用第一段'));
  await screen.findByLabelText('引用的文档范围');
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '缩短第一段' } });
  fireEvent.click(screen.getByText('send'));
  await screen.findByText('文档版本已更新');
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    text: '缩短第一段',
    plugins: [],
    documentReferences: [{ selection: documentSelection, annotations: [] }]
  });
  expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe('缩短第一段');
  expect(screen.getByLabelText('引用的文档范围')).toBeTruthy();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe('')
  );
});
it('prepares a watch review without sending it or granting write access to the latest versions', async () => {
  localStorage.setItem('keeco.document-operation-mode.v1:user', 'edit');
  const source = {
    ...documentSelection,
    documentId: 'table',
    name: '预算.xlsx',
    format: 'xlsx',
    blockId: undefined,
    sheetId: 's1',
    cell: 'B3'
  };
  listWatches.mockResolvedValue({
    items: [
      {
        id: 'watch',
        revision: 1,
        references: [
          { selection: source, comparisonRole: 'source', intent: 'analyze', annotations: [] },
          {
            selection: documentSelection,
            comparisonRole: 'target',
            intent: 'analyze',
            annotations: []
          }
        ],
        heads: [{ ...source, version: 3, digest: 'b'.repeat(64) }, documentSelection]
      }
    ]
  });
  const submit = okSubmit();
  renderDocumentComposer(hookWith(submit));
  expect(listWatches).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('打开协作文档'));
  fireEvent.click(await screen.findByText('1 组文档待复核'));
  fireEvent.click(await screen.findByText('按原位置放入只读草稿'));
  expect((screen.getByLabelText('message') as HTMLInputElement).value).toContain('只读复核');
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]?.[0].documentReferences).toMatchObject([
    {
      selection: { documentId: 'table', version: 3, digest: 'b'.repeat(64), cell: 'B3' },
      comparisonRole: 'source',
      intent: 'analyze'
    },
    {
      selection: { documentId: 'doc', version: 2, blockId: 'p1' },
      comparisonRole: 'target',
      intent: 'analyze'
    }
  ]);
});

it('keeps the selected evidence read-only and requires review even with direct editing enabled', async () => {
  localStorage.setItem('keeco.document-operation-mode.v1:user', 'edit');
  const submit = okSubmit();
  renderDocumentComposer(hookWith(submit));
  fireEvent.click(screen.getByText('打开协作文档'));
  fireEvent.click(await screen.findByText('引用第一段'));
  expect(screen.queryByText('跨文档核对')).toBeNull();
  fireEvent.click(screen.getByText('引用明细表'));
  fireEvent.click(await screen.findByText('跨文档核对'));
  fireEvent.click(await screen.findByText('明细.xlsx'));
  await screen.findByText(/只读基准 · 明细.xlsx/);
  expect(screen.getByText('退出核对并恢复直接修改')).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
  expect((screen.getByLabelText('message') as HTMLInputElement).value).toContain('受影响的结论');
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '核对一季度收入' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    text: '核对一季度收入',
    documentReferences: [
      { selection: documentSelection, comparisonRole: 'target', intent: 'suggest' },
      {
        selection: { documentId: 'data', range: 'A1:C4' },
        comparisonRole: 'source',
        intent: 'analyze'
      }
    ]
  });
});

it('keeps the original source at the reference limit and honours analysis mode after restoring a draft', async () => {
  localStorage.setItem('keeco.document-operation-mode.v1:user', 'analyze');
  saveSessionDocumentReferences(
    'user',
    'new',
    Array.from({ length: 16 }, (_, index) => ({
      selection: {
        ...documentSelection,
        documentId: index ? 'report' : 'evidence',
        name: index ? '汇报.docx' : '原始记录.docx',
        blockId: 'p' + index,
        label: '段落' + index
      },
      annotations: [],
      comparisonRole: index ? 'target' : 'source'
    }))
  );
  const submit = okSubmit();
  renderDocumentComposer(hookWith(submit));
  await screen.findByText(/只读基准 · 原始记录.docx/);
  fireEvent.click(screen.getByText('打开协作文档'));
  fireEvent.click(await screen.findByText('引用明细表'));
  await screen.findByText(/核对最多支持 16 处引用/);
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '只检查结论' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const sent = submit.mock.calls[0]?.[0].documentReferences;
  expect(sent).toHaveLength(16);
  expect(sent[0]).toMatchObject({
    selection: { documentId: 'evidence' },
    comparisonRole: 'source'
  });
  for (const reference of sent) expect(reference.intent).toBe('analyze');
});

it('preserves the user draft and blocks an incomplete comparison until explicitly cleared', async () => {
  const submit = okSubmit();
  renderDocumentComposer(hookWith(submit));
  fireEvent.click(screen.getByText('打开协作文档'));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '核对金额' } });
  fireEvent.click(await screen.findByText('引用第一段'));
  fireEvent.click(screen.getByText('引用明细表'));
  fireEvent.click(await screen.findByText('跨文档核对'));
  fireEvent.click(await screen.findByText('明细.xlsx'));
  fireEvent.click(screen.getByLabelText('移除文档引用 第一季度'));
  await screen.findByText('请补齐基准和待核对文档，或退出核对。');
  fireEvent.click(screen.getByText('send'));
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('退出核对'));
  expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe('核对金额');
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]?.[0].documentReferences[0]).not.toHaveProperty('comparisonRole');
});

it('keeps a read-only PDF source reference in analysis mode despite a saved edit preference', async () => {
  localStorage.setItem('keeco.document-operation-mode.v1:user', 'edit');
  const submit = vi.fn().mockResolvedValue({ ok: true });
  renderDocumentComposer(hookWith(submit));
  fireEvent.click(screen.getByText('打开协作文档'));
  fireEvent.click(await screen.findByText('引用 PDF 原文'));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '分析这一段' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]?.[0].documentReferences[0]).toMatchObject({
    selection: { format: 'pdf', page: 1, startCharacter: 0, endCharacter: 3 },
    intent: 'analyze'
  });
});

it('keeps browsing independent from sending and scopes only an explicit document reference', async () => {
  const submit = vi.fn().mockResolvedValue({ ok: true });
  renderDocumentComposer(hookWith(submit));
  fireEvent.click(screen.getByText('打开协作文档'));
  expect(screen.queryByLabelText('引用的文档范围')).toBeNull();
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '普通问题' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]?.[0]).not.toHaveProperty('documentReferences');
  fireEvent.click(screen.getByText('引用第一段'));
  await screen.findByLabelText('引用的文档范围');
  fireEvent.click(screen.getByRole('button', { name: '查看 1 处引用' }));
  fireEvent.click(await screen.findByRole('button', { name: '文档操作设置' }));
  fireEvent.mouseDown(await screen.findByRole('combobox', { name: '文档操作方式' }));
  fireEvent.click(
    await screen.findByText('直接修改并保存', { selector: '.ant-select-item-option-content' })
  );
  // Adding another idea for the same source must preserve the user's chosen intent.
  fireEvent.click(screen.getByText('引用第一段'));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '再精简一些' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() =>
    expect(submit.mock.calls[1]?.[0].documentReferences[0]).toMatchObject({
      selection: documentSelection,
      intent: 'edit'
    })
  );
  await waitFor(() =>
    expect((screen.getByLabelText('message') as HTMLInputElement).value).toBe('')
  );
  fireEvent.click(screen.getByText('关闭协作文档'));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '普通问题' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
  expect(submit.mock.calls[2]?.[0]).not.toHaveProperty('documentReferences');
});

it('restores checkpoint text, mode and real attachment views without sending, preserving edits on reload', async () => {
  runtimeModes.current = runtimeModeCatalog([runtimeModeItem()]);
  attachmentsApi.get.mockResolvedValue({
    id: 'attachment-checkpoint',
    name: 'original.pdf',
    mediaType: 'application/pdf',
    sizeBytes: 12,
    status: 'ready'
  });
  get.mockResolvedValue({ items: [] });
  const submit = okSubmit();
  const hook = hookWith(submit, {
    session: {
      id: 's1',
      recovery: {
        id: 'recovery-one',
        inputSeq: 2,
        draft: {
          text: '检查点输入',
          attachmentVersionIds: ['attachment-checkpoint'],
          runtimeMode: { id: 'mode-fast', revision: 'r1' }
        }
      }
    }
  });
  localStorage.setItem('keeco.session.draft.user.new', '后来的草稿');
  renderComposer(hook);
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('检查点输入');
  expect(await screen.findByText('original.pdf:ready')).toBeTruthy();
  expect(loadSessionCapabilities('user', 'new').runtimeMode).toEqual({
    id: 'mode-fast',
    revision: 'r1'
  });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '我修改过的检查点输入' } });
  cleanup();
  renderComposer(hook);
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
    '我修改过的检查点输入'
  );
  await screen.findByText('original.pdf:ready');
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    text: '我修改过的检查点输入',
    runtimeMode: { id: 'mode-fast', revision: 'r1' },
    attachments: [{ fileId: 'attachment-checkpoint' }]
  });
});

it.each(['new', 'project:target-project', 'session:target'] as const)(
  'appends an intent summary to the restored %s draft without submitting',
  async (scope) => {
    const draft = await import('./sessionDraft');
    draft.saveSessionDraft('user', scope, '目标原稿');
    const submit = okSubmit();
    renderWithProps(hookWith(submit), {
      scope,
      prefill: { key: 'intent-suggestion', text: '确认的摘要' }
    });
    await waitFor(() =>
      expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
        '目标原稿\n确认的摘要'
      )
    );
    expect(draft.loadSessionDraft('user', scope)).toBe('目标原稿\n确认的摘要');
    expect(submit).not.toHaveBeenCalled();
  }
);

it('omits project selection from an existing session composer while preserving its draft', async () => {
  renderWithProps(
    hookWith(okSubmit(), {
      session: { id: 'existing-session', title: '已有会话', projectId: null, lifecycle: 'active' }
    }),
    { scope: 'session:existing-session' }
  );
  expect(screen.queryByLabelText('项目上下文')).toBeNull();
  expect(screen.queryByRole('button', { name: '选择项目' })).toBeNull();
  expect(screen.queryByRole('button', { name: '新建项目' })).toBeNull();
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留我的草稿' } });
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留我的草稿');
});

it('skips desktop folder probes for the mobile owner', () => {
  auth.local = true;
  viewport.compact = true;
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  try {
    renderWithProps(
      hookWith(okSubmit(), {
        role: 'owner',
        session: { id: 'mobile-session', lifecycle: 'open' }
      }),
      { scope: 'session:mobile-session' }
    );
    expect(get).not.toHaveBeenCalledWith('/api/v1/session-folders');
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  { projectId: null, folder: null, offersAccess: true },
  { projectId: 'target-project', folder: null, offersAccess: false },
  {
    projectId: 'target-project',
    folder: { id: 'root', path: '/repositories/legacy' },
    offersAccess: false
  }
])(
  'sends code requests without a folder selection and respects existing bindings ($projectId, $folder)',
  async ({ projectId, folder, offersAccess }) => {
    auth.local = true;
    get.mockImplementation(async (url: string) => {
      if (url === '/api/v1/session-folders') return { available: true };
      if (url.endsWith('/coding-folder')) return { folder };
      return { items: [], recommendations: [] };
    });
    const submit = okSubmit();
    renderWithProps(
      hookWith(submit, {
        role: 'owner',
        session: { id: 'existing-session', projectId, lifecycle: 'open' }
      }),
      { scope: 'session:existing-session' }
    );
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith('/api/v1/sessions/existing-session/coding-folder')
    );
    if (folder) expect(await screen.findByTitle(folder.path)).toBeTruthy();
    if (offersAccess) expect(await screen.findByText('访问本地文件夹')).toBeTruthy();
    else expect(screen.queryByText('访问本地文件夹')).toBeNull();
    expect(screen.queryByText('查找技能')).toBeNull();
    expect(screen.queryByText('选择工作文件夹')).toBeNull();
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '写一个排序函数' } });
    fireEvent.click(screen.getByText('send'));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: '写一个排序函数' }))
    );
    expect(command.mock.calls.some(([url]) => url === '/api/v1/session-folders/choose')).toBe(
      false
    );
  }
);

it('binds a local folder only after explicit selection and preserves the draft on cancellation', async () => {
  auth.local = true;
  const bindingPath = '/api/v1/sessions/existing-session/coding-folder';
  get.mockImplementation(async (url: string) => {
    if (url === '/api/v1/session-folders') return { available: true };
    if (url === bindingPath) return { folder: null };
    return { items: [], recommendations: [] };
  });
  const submit = okSubmit();
  renderWithProps(
    hookWith(submit, {
      role: 'owner',
      session: { id: 'existing-session', projectId: null, lifecycle: 'open' }
    }),
    { scope: 'session:existing-session' }
  );
  const input = screen.getByLabelText('message');
  fireEvent.change(input, { target: { value: '修改本地代码' } });
  const access = await screen.findByText('访问本地文件夹');
  command.mockResolvedValueOnce({ selection: null });
  await act(async () => {
    fireEvent.click(access);
  });
  expect(command.mock.calls.some(([url]) => url === '/api/v1/session-folders/choose')).toBe(false);
  fireEvent.click(await screen.findByRole('button', { name: '选择文件夹' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '选择文件夹' }).hasAttribute('disabled')).toBe(false)
  );
  expect(command).toHaveBeenCalledWith('/api/v1/session-folders/choose', {});
  expect(command.mock.calls.some(([url]) => url === bindingPath)).toBe(false);
  expect((input as HTMLTextAreaElement).value).toBe('修改本地代码');
  command.mockResolvedValueOnce({
    selection: { name: 'example', path: '/repositories/example', token: 'picker-token' }
  });
  command.mockResolvedValueOnce({ folder: { id: 'root', path: '/repositories/example' } });
  fireEvent.click(screen.getByRole('button', { name: '选择文件夹' }));
  expect(await screen.findByText('/repositories/example')).toBeTruthy();
  expect(screen.getByRole('dialog').textContent).toContain('可读写');
  expect(command.mock.calls.some(([url]) => url === bindingPath)).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '确认关联' }));
  expect(await screen.findByTitle('/repositories/example')).toBeTruthy();
  expect(command).toHaveBeenCalledWith(bindingPath, { selectionToken: 'picker-token' });
  expect(screen.queryByText('访问本地文件夹')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

describe('session folder grants', () => {
  const endpoint = '/api/v1/sessions/existing-session/granted-folders';
  const path = '/work/reference';
  const select = { selection: { path, token: 'selection-token' } };
  const grant = { id: 'folder-id', path, access: 'read' };
  function openSession(
    failFirst = false,
    folders: (typeof grant)[] = [],
    binding: string | null = null
  ) {
    auth.local = true;
    get.mockImplementation(async (url: string) => {
      if (url === '/api/v1/session-folders') return { available: true };
      if (url.endsWith('/coding-folder'))
        return { folder: binding ? { id: 'root', path: binding } : null };
      if (url === endpoint) {
        if (failFirst) {
          failFirst = false;
          throw new Error('offline');
        }
        return { folders };
      }
      return { items: [], recommendations: [] };
    });
    return renderWithProps(
      hookWith(okSubmit(), {
        role: 'owner',
        session: { id: 'existing-session', projectId: 'project-id', lifecycle: 'open' }
      }),
      { scope: 'session:existing-session' }
    );
  }
  it.each([
    { binding: null, main: 'project', paths: ['/work/project', '/work/docs', path] },
    { binding: '/work/legacy', main: 'legacy', paths: ['/work/legacy', path] }
  ])(
    'shows just the active main folder and keeps the other folders in @ ($main)',
    async ({ binding, main, paths }) => {
      projectFolder.path = '/work/project';
      openSession(false, [grant], binding);
      const button = await screen.findByRole('button', { name: main });
      expect(button.getAttribute('data-button-type')).toBe('text');
      expect(button.title).toBe(paths[0]);
      expect(screen.queryByText('可读写')).toBeNull();
      expect(screen.queryByText('只读')).toBeNull();
      expect(screen.queryByTitle(path)).toBeNull();
      expect(screen.queryByTitle('/work/docs')).toBeNull();
      await waitFor(() =>
        expect(screen.getByTestId('folder-mentions').textContent).toBe(JSON.stringify(paths))
      );
      fireEvent.click(button);
      const dialog = within(await screen.findByRole('dialog', { name: '管理文件夹' }));
      expect(dialog.getByText(paths[0])).toBeTruthy();
      expect(Boolean(dialog.queryByText('/work/docs'))).toBe(!binding);
      removeGrant.mockResolvedValueOnce({ folders: [] });
      fireEvent.click(dialog.getByRole('button', { name: /撤销对.*reference.*的授权/ }));
      await waitFor(() =>
        expect(screen.getByTestId('folder-mentions').textContent).toBe(
          JSON.stringify(paths.slice(0, -1))
        )
      );
      expect(dialog.queryByText(path)).toBeNull();
    }
  );
  it('offers a retry instead of presenting failed permission reads as an empty grant list', async () => {
    openSession(true);
    await screen.findByText('文件夹授权读取失败。');
    expect(screen.queryByRole('button', { name: '授权文件夹' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByRole('button', { name: '授权文件夹' });
    expect(screen.queryByText('文件夹授权读取失败。')).toBeNull();
  });
  it('requires confirmation of the selected path, defaults to read and can revoke a grant', async () => {
    openSession();
    const choose = await screen.findByRole('button', { name: '授权文件夹' });
    command.mockResolvedValueOnce(select);
    fireEvent.click(choose);
    await screen.findByText(path);
    expect((screen.getByRole('radio', { name: '只读' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(command.mock.calls.some(([url]) => url === endpoint)).toBe(false);

    command.mockResolvedValueOnce(select).mockResolvedValueOnce({ folders: [grant] });
    fireEvent.click(choose);
    fireEvent.click(await screen.findByRole('button', { name: '确认授权' }));
    await screen.findByRole('button', { name: '管理文件夹' });
    expect(screen.queryByTitle(path)).toBeNull();
    expect(command).toHaveBeenCalledWith(endpoint, {
      selectionToken: select.selection.token,
      access: 'read'
    });

    command
      .mockResolvedValueOnce(select)
      .mockResolvedValueOnce({ folders: [{ ...grant, access: 'write' }] });
    fireEvent.click(choose);
    const dialog = within(await screen.findByRole('dialog', { name: '授权文件夹' }));
    expect(dialog.getByText('当前授权')).toBeTruthy();
    fireEvent.click(dialog.getByRole('radio', { name: '可读写' }));
    fireEvent.click(dialog.getByRole('button', { name: '确认授权' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '授权文件夹' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '管理文件夹' }));
    const details = within(await screen.findByRole('dialog', { name: '管理文件夹' }));
    expect(details.getByText(path)).toBeTruthy();
    expect(details.getByText('可读写')).toBeTruthy();
    expect(command).toHaveBeenCalledWith(endpoint, {
      selectionToken: select.selection.token,
      access: 'write'
    });

    removeGrant.mockResolvedValueOnce({ folders: [] });
    fireEvent.click(screen.getByRole('button', { name: /撤销对.*reference.*的授权/ }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '管理文件夹' })).toBeNull());
    expect(removeGrant).toHaveBeenCalledWith(endpoint + '/folder-id/delete');
  });

  it('discards a consumed selection and ignores a late chooser after the scope changes', async () => {
    const rendered = openSession();
    command.mockResolvedValueOnce(select).mockRejectedValueOnce(new Error('选择已过期'));
    fireEvent.click(await screen.findByRole('button', { name: '授权文件夹' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认授权' }));
    await screen.findByText('选择已过期');
    expect(screen.queryByRole('button', { name: '确认授权' })).toBeNull();
    let finish!: (value: typeof select) => void;
    command.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    fireEvent.click(screen.getByRole('button', { name: '重新选择' }));
    rendered.rerenderWith({ scope: 'session:another-session' });
    await act(async () => finish(select));
    expect(screen.queryByText(path)).toBeNull();
    expect(command.mock.calls.filter(([url]) => url === endpoint)).toHaveLength(1);
  });
});

it('places workspace and file picker failures above the project toolbar', () => {
  mobileMediaPicker.error = '文件选择失败。';
  const workspaceCommandError = '白板创建失败，请重试。';
  renderWithProps(hookWith(okSubmit()), {
    workspaceCommandError,
    projectContext: { projectId: null, onChange: vi.fn(), onRestore: vi.fn() }
  });

  const toolbar = screen.getByRole('button', { name: '选择项目' });
  for (const message of [workspaceCommandError, mobileMediaPicker.error]) {
    const notice = screen.getByText(message);
    expect(notice.closest('[role="alert"]')).toBeTruthy();
    expect(notice.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});

it('preserves an existing session project and draft when a waiting panel opens and closes', async () => {
  const submit = okSubmit();
  const session = hookWith(submit, {
    session: {
      id: 'existing-session',
      title: '已有会话',
      projectId: 'target-project',
      lifecycle: 'open'
    }
  });
  const props = { scope: 'session:existing-session' as const };
  const view = renderWithProps(session, props);
  expect(screen.queryByLabelText('项目上下文')).toBeNull();
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留我的草稿' } });

  view.rerenderWith({
    ...props,
    attachedTop: <section aria-label="待你处理">希望以哪种格式交付？</section>
  });
  expect(screen.getByRole('region', { name: '待你处理' })).toBeTruthy();
  expect(screen.queryByLabelText('项目上下文')).toBeNull();
  expect(screen.queryByRole('button', { name: '选择项目' })).toBeNull();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留我的草稿');

  view.rerenderWith({ ...props, attachedTop: null });
  expect(screen.queryByLabelText('项目上下文')).toBeNull();
  expect(screen.queryByRole('region', { name: '待你处理' })).toBeNull();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留我的草稿');
  expect(session.state.session?.projectId).toBe('target-project');
  expect(submit).not.toHaveBeenCalled();
});

it('switches a new draft with restored attachments and keeps the target draft recoverable', async () => {
  const draft = await import('./sessionDraft');
  draft.saveSessionAttachmentRefs('user', 'new', [
    { fileId: 'project-file', name: 'brief.txt', mimeType: 'text/plain', sizeBytes: 5 }
  ]);
  draft.saveSessionDraft('user', 'project:target-project', '目标原稿');
  attachmentsApi.get.mockResolvedValue({
    id: 'project-file',
    name: 'brief.txt',
    mediaType: 'text/plain',
    sizeBytes: 5,
    status: 'ready'
  });
  const onChange = vi.fn();
  renderWithProps(hookWith(okSubmit()), {
    projectContext: { projectId: null, onChange, onRestore: vi.fn() }
  });
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '选择项目' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '当前正文' } });
  fireEvent.click(screen.getByRole('button', { name: '选择项目' }));
  fireEvent.click(await screen.findByRole('button', { name: /目标项目/ }));
  await screen.findByText('目标项目已有草稿');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '使用当前草稿' }));
  expect(onChange).toHaveBeenCalledWith('target-project');
  expect(draft.loadSessionDraft('user', 'project:target-project')).toBe('当前正文');
  expect(draft.loadSessionAttachmentRefs('user', 'project:target-project')[0]?.fileId).toBe(
    'project-file'
  );
  draft.restorePreviousSessionDraft('user', 'project:target-project');
  expect(draft.loadSessionDraft('user', 'project:target-project')).toBe('目标原稿');
});

it('blocks project switching while an upload is in flight', async () => {
  let complete!: (value: unknown) => void;
  attachmentsApi.upload.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      })
  );
  const onChange = vi.fn();
  renderWithProps(hookWith(okSubmit()), {
    projectContext: { projectId: null, onChange, onRestore: vi.fn() }
  });
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '选择项目' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  fireEvent.change(screen.getByLabelText('upload'), {
    target: { files: [new File(['hello'], 'brief.txt')] }
  });
  expect((screen.getByRole('button', { name: '选择项目' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(onChange).not.toHaveBeenCalled();
  act(() => expect(prepareWorkContextChange()).toBe(false));
  await act(async () =>
    complete({
      id: 'project-file',
      name: 'brief.txt',
      mediaType: 'text/plain',
      sizeBytes: 5,
      status: 'ready'
    })
  );
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '选择项目' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
});

it('saves text and restored attachments under the original identity before entering personal space', async () => {
  const draft = await import('./sessionDraft');
  draft.saveSessionAttachmentRefs('user', 'new', [
    { fileId: 'original-file', name: 'original.txt', mimeType: 'text/plain', sizeBytes: 5 }
  ]);
  attachmentsApi.get.mockResolvedValue({
    id: 'original-file',
    name: 'original.txt',
    mediaType: 'text/plain',
    sizeBytes: 5,
    status: 'ready'
  });
  renderWithProps(hookWith(okSubmit()), {});
  await screen.findByText('original.txt:ready');
  fireEvent.change(screen.getByLabelText('message'), {
    target: { value: '组织空间中未发送的内容' }
  });
  await waitFor(() => expect(draft.loadSessionAttachmentRefs('user', 'new')).toHaveLength(1));
  act(() => expect(prepareWorkContextChange()).toBe(true));
  expect(draft.loadSessionDraft('user', 'new')).toBe('组织空间中未发送的内容');
  expect(draft.loadSessionAttachmentRefs('user', 'new')[0]?.fileId).toBe('original-file');
  expect(draft.loadSessionDraft('personal-user', 'new')).toBe('');
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota');
  });
  act(() => expect(prepareWorkContextChange()).toBe(false));
  write.mockRestore();
  expect(draft.loadSessionDraft('user', 'new')).toBe('组织空间中未发送的内容');
});

const defaultRead = vi.hoisted(() => ({ failed: false, refetch: vi.fn() }));
vi.mock('../../shared/hooks/useUserDefaultModel', () => ({
  useUserDefaultModel: () => ({
    isError: defaultRead.failed,
    errorMessage: defaultRead.failed ? '默认模型读取失败，请重试。' : undefined,
    refetch: defaultRead.refetch,
    data: {
      defaultModelId: 'auto',
      effectiveModelId: 'default-model',
      displayName: 'Default',
      available: true
    },
    label: 'Default · 默认',
    save: { mutate: vi.fn() }
  })
}));

it('retries a failed default model read in place without sending or replacing the draft', () => {
  defaultRead.failed = true;
  const submit = okSubmit();
  renderComposer(hookWith(submit));
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '查询专注状态' } });
  fireEvent.click(screen.getByRole('button', { name: '默认模型读取失败，请重试。' }));
  expect(defaultRead.refetch).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  expect(input.value).toBe('查询专注状态');
});

it('keeps the welcome content outside the bottom composer', () => {
  const { container } = renderWithProps(hookWith(okSubmit()), { showStart: true });
  const welcome = container.querySelector('.agent-conversation-welcome');
  const composer = container.querySelector('.sess-composer-wrap');
  expect(welcome).toBeTruthy();
  expect(welcome?.nextElementSibling).toBe(composer);
  expect(composer?.querySelector('.sess-start')).toBeNull();
});
it('keeps a project draft on the same welcome area and grounds it in that project', async () => {
  get.mockImplementation(async (path) =>
    path === '/api/v1/session-recommendations'
      ? {
          recommendations: [
            { id: 'recommendation', title: '跟进重点', prompt: '梳理项目重点事项', source: '重点' }
          ]
        }
      : { items: [] }
  );
  const { container } = renderWithProps(hookWith(okSubmit()), {
    showStart: true,
    scope: 'project:target-project',
    projectContext: { projectId: 'target-project', onChange: vi.fn(), onRestore: vi.fn() }
  });
  const welcome = container.querySelector('.agent-conversation-welcome');
  // The welcome area fills the column, so the composer stays at the bottom.
  expect(welcome?.nextElementSibling).toBe(container.querySelector('.sess-composer-wrap'));
  expect(await screen.findByRole('button', { name: /跟进重点/ })).toBeTruthy();
  expect(get).toHaveBeenCalledWith('/api/v1/session-recommendations', {
    query: { projectId: 'target-project', sessionId: undefined }
  });
});
// ---- 交互目标标注（§12.3 / WP09 步骤 4）--------------------------------------

const annotationMark = {
  resourceId: 'res-1',
  targetRef: 'dom:btn',
  observationId: 'obs-9',
  revision: 6,
  note: '确认按钮',
  targetName: '提交'
};

function renderWithAnnotations(
  session: UseSessionViewResult,
  annotations: (typeof annotationMark)[],
  handlers: {
    onRemoveAnnotation?: (index: number) => void;
    onAnnotationsSent?: () => void;
  } = {}
) {
  // Steer only composes with the immediate append mode (default is queue).
  setMessageAppendMode('immediate', 'user');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <SessionComposerAdapter
            scope="session:s1"
            session={session}
            pendingAnnotations={annotations}
            onRemoveAnnotation={handlers.onRemoveAnnotation}
            onAnnotationsSent={handlers.onAnnotationsSent}
          />
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
}

it.each([
  ['docx', { blockId: 'p1' }],
  ['xlsx', { sheetId: 's1', range: 'A1:B2' }],
  ['pptx', { slideId: 'slide-1', elementId: 'title' }]
] as const)(
  'sends a selected %s target with the draft to the active writer, even in queue mode',
  async (format, locator) => {
    const submit = okSubmit();
    const session = hookWith(submit, { ...openSessionState(), liveRun: { runId: 'run-1' } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const file = { runId: 'run-1', documentId: 'doc', name: '报告.' + format, version: 5, format };
    function Selection() {
      const publish = usePublishOfficeWriters();
      useEffect(() => publish?.([file]), [publish]);
      const revise = useOfficeRevisionRequest('doc');
      return (
        <button
          onClick={() => revise?.([{ ...file, ...locator, digest: 'digest', label: '选中的内容' }])}
        >
          引用选区
        </button>
      );
    }
    render(
      <QueryClientProvider client={client}>
        <ConfigProvider theme={{ token: { motion: false } }}>
          <MemoryRouter>
            <OfficeWritingFeedbackProvider scope="session:s1" runId="run-1">
              <Selection />
              <OfficeComposerIntegrationProvider>
                <SessionComposerAdapter scope="session:s1" session={session} />
              </OfficeComposerIntegrationProvider>
            </OfficeWritingFeedbackProvider>
          </MemoryRouter>
        </ConfigProvider>
      </QueryClientProvider>
    );
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '改为案例分析' } });
    fireEvent.click(screen.getByText('引用选区'));
    expect(screen.getByText(file.name + ' · 选中的内容')).toBeTruthy();
    fireEvent.click(screen.getByText('send'));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]?.[0]).toMatchObject({
      kind: 'steer',
      targetRunId: 'run-1',
      text: expect.stringMatching(/选中的内容[\s\S]*改为案例分析/)
    });
    expect(submit.mock.calls[0]?.[0].text).toContain(JSON.stringify(locator));
    expect(screen.queryByText(file.name + ' · 选中的内容')).toBeNull();
  }
);

it('shows pending target annotations as removable chips and rides them on a steer send', async () => {
  const submit = okSubmit();
  const onRemoveAnnotation = vi.fn();
  const onAnnotationsSent = vi.fn();
  renderWithAnnotations(
    hookWith(submit, { ...openSessionState(), liveRun: { runId: 'run-1' } }),
    [annotationMark],
    {
      onRemoveAnnotation,
      onAnnotationsSent
    }
  );
  expect(screen.getByText(/提交：确认按钮（观察 rev 6）/)).toBeTruthy();

  fireEvent.change(screen.getByLabelText('message'), { target: { value: '点这个按钮' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const call = submit.mock.calls[0]?.[0] as Record<string, unknown>;
  expect(call['kind']).toBe('steer');
  expect(call['annotations']).toEqual([annotationMark]);
  expect(onAnnotationsSent).toHaveBeenCalledTimes(1);
  expect(onRemoveAnnotation).not.toHaveBeenCalled();
});

it('an annotation-only steer is a valid send without user prose', async () => {
  const submit = okSubmit();
  const onAnnotationsSent = vi.fn();
  renderWithAnnotations(
    hookWith(submit, { ...openSessionState(), liveRun: { runId: 'run-1' } }),
    [annotationMark],
    {
      onAnnotationsSent
    }
  );
  expect(screen.getByTestId('additional-content').textContent).toBe('true');
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const call = submit.mock.calls[0]?.[0] as Record<string, unknown>;
  expect(call['text']).toBe('');
  expect(call['annotations']).toEqual([annotationMark]);
  expect(onAnnotationsSent).toHaveBeenCalledTimes(1);
});

it('without a live run the send stays a plain advance: annotations wait, chips removable', async () => {
  const submit = okSubmit();
  const onRemoveAnnotation = vi.fn();
  const onAnnotationsSent = vi.fn();
  renderWithAnnotations(hookWith(submit, openSessionState()), [annotationMark], {
    onRemoveAnnotation,
    onAnnotationsSent
  });

  expect(screen.getByText('暂无可追加的任务；目标标注保存在这里，随下一次补充发送。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '移除目标标注' }));
  expect(onRemoveAnnotation).toHaveBeenCalledWith(0);

  fireEvent.change(screen.getByLabelText('message'), { target: { value: '新任务' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  const call = submit.mock.calls[0]?.[0] as Record<string, unknown>;
  expect(call['kind']).toBe('advance');
  expect(call).not.toHaveProperty('annotations');
  expect(onAnnotationsSent).not.toHaveBeenCalled();
});

it('home actions edit the shared draft and use the same submission path', async () => {
  const submit = okSubmit();
  renderWithProps(hookWith(submit), {
    renderSurface: ({ composer, preparePrompt, ready, startFresh }) => (
      <>
        <button onClick={() => preparePrompt('理清一个想法', true)}>首页想法</button>
        <button disabled={!ready} onClick={startFresh}>
          首页新会话
        </button>
        {composer}
      </>
    )
  });
  await waitFor(() =>
    expect((screen.getByText('首页新会话') as HTMLButtonElement).disabled).toBe(false)
  );
  fireEvent.click(screen.getByText('首页想法'));
  const message = screen.getByLabelText('message') as HTMLTextAreaElement;
  expect(message.value).toBe('理清一个想法');
  fireEvent.change(message, { target: { value: '自己的草稿' } });
  fireEvent.click(screen.getByText('首页想法'));
  expect(message.value).toBe('自己的草稿');
  fireEvent.click(screen.getByText('send'));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: '自己的草稿' }))
  );
  fireEvent.change(message, { target: { value: '下一条草稿' } });
  fireEvent.click(screen.getByText('首页新会话'));
  expect(message.value).toBe('');
  const { loadSessionDraft } = await import('./sessionDraft');
  expect(loadSessionDraft('user', 'new')).toBe('');
});

it('keeps the draft and links to agent management when a native session has no active grant', async () => {
  externalCatalog.agents = [
    {
      provider: 'codex',
      name: 'Codex',
      aliases: [],
      installed: true,
      available: true,
      state: 'available',
      message: '',
      installationUrl: '',
      authentication: 'signed-in'
    }
  ];
  get.mockResolvedValue({ grant: null });
  const submit = vi.fn();
  renderWithProps(
    hookWith(submit, {
      session: {
        id: 'native-session',
        title: '原生会话',
        projectId: null,
        lifecycle: 'active',
        externalAgent: {
          provider: 'codex',
          resumeSupported: true,
          projectPath: '/test/work',
          sessionRef: 'native-reference'
        }
      }
    }),
    { scope: 'session:native-session', agentId: 'external:codex' }
  );
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '@Codex 继续处理' } });
  fireEvent.click(screen.getByText('send'));
  const settings = await screen.findByRole('link', { name: '打开智能体设置' });
  expect(settings.getAttribute('href')).toBe(
    '/settings/capabilities/agents?external=codex&directorySession=native-session'
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('@Codex 继续处理');
  expect(get).toHaveBeenCalledWith('/api/v1/external-agents/codex/projects/active', {
    query: { sessionId: 'native-session' }
  });
});

it.each([undefined, '/different/folder'])(
  'blocks a changed or unlinked project without repeating native consent: %s',
  async (path) => {
    projectFolder.revision = 1;
    projectFolder.path = path;
    externalCatalog.agents = [
      {
        provider: 'codex',
        name: 'Codex',
        aliases: [],
        installed: true,
        available: true,
        state: 'available',
        message: '',
        installationUrl: '',
        authentication: 'signed-in'
      }
    ];
    const submit = vi.fn();
    renderWithProps(
      hookWith(submit, {
        session: {
          id: 'native-session',
          title: '原生会话',
          projectId: 'native-project',
          lifecycle: 'active',
          externalAgent: {
            provider: 'codex',
            resumeSupported: true,
            projectPath: '/test/work',
            sessionRef: 'native-reference'
          }
        }
      }),
      { scope: 'session:native-session', agentId: 'external:codex' }
    );
    await act(async () => {});
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '继续' } });
    fireEvent.click(screen.getByText('send'));
    await screen.findByText(
      '项目文件夹已变更或解除关联，无法沿用原会话目录。请恢复原目录关联或新建会话。'
    );
    expect(submit).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  }
);

it('restores the original directory grant on reopen and sends directly', async () => {
  externalCatalog.agents = [
    {
      provider: 'codex',
      name: 'Codex',
      aliases: [],
      installed: true,
      available: true,
      state: 'available',
      message: '',
      installationUrl: '',
      authentication: 'signed-in'
    }
  ];
  get.mockResolvedValue({ grant: { id: 'grant' } });
  const submit = vi.fn().mockResolvedValue({});
  renderWithProps(
    hookWith(submit, {
      session: {
        id: 'native-session',
        title: '原生会话',
        projectId: 'native-project',
        lifecycle: 'active',
        externalAgent: {
          provider: 'codex',
          resumeSupported: true,
          projectPath: '/test/work',
          sessionRef: 'native-reference'
        }
      }
    }),
    { scope: 'session:native-session', agentId: 'external:codex' }
  );
  await act(async () => {});
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '接着做' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([
  ['ready', { role: 'owner', eventHead: 4, session: { id: 's1', lifecycle: 'open' } }, true],
  ['new', {}, false],
  [
    'running',
    {
      role: 'owner',
      eventHead: 4,
      session: { id: 's1', lifecycle: 'open' },
      liveRun: { id: 'run-1' }
    },
    false
  ],
  ['viewer', { role: 'viewer', eventHead: 4, session: { id: 's1', lifecycle: 'open' } }, false]
] as const)(
  'only offers context compaction for an idle owned session: %s',
  async (_, state, enabled) => {
    const submit = okSubmit();
    compactApi.mockClear();
    renderWithProps(hookWith(submit, state), {});
    const compact = screen.getByRole('button', { name: '压缩' }) as HTMLButtonElement;
    expect(compact.disabled).toBe(!enabled);
    fireEvent.click(compact);
    await waitFor(() => expect(compactApi).toHaveBeenCalledTimes(enabled ? 1 : 0));
    if (enabled) {
      expect(compactApi).toHaveBeenCalledWith(
        's1',
        { modelId: 'default-model' },
        expect.any(AbortSignal)
      );
      await waitFor(() =>
        expect(
          screen.getByText('上下文已压缩，原始消息仍保留。').closest('[role]')?.getAttribute('role')
        ).toBe('status')
      );
    }
    expect(submit).not.toHaveBeenCalled();
  }
);

it('loads saved task defaults, updates inherited controls and sends supported parameters after remount', async () => {
  modelCatalog.current = [
    {
      modelId: 'default-model',
      nativeProtocols: ['openai.chat'],
      protocolCapabilities: {
        'openai.chat': {
          parameterProfile: {
            revision: 'r1',
            controls: [
              {
                id: 'reasoning.effort',
                widget: 'select',
                options: [{ value: 'low' }, { value: 'high' }]
              },
              {
                id: 'execution.speed',
                widget: 'select',
                options: [{ value: 'fast' }, { value: 'stable' }]
              }
            ]
          }
        }
      }
    }
  ];
  updateUserTaskDefaults({ permission: 'always_ask', thinking: 'high', speed: 'stable' });
  const submit = okSubmit();
  const view = renderWithProps(hookWith(submit), {});
  expect(screen.getByTestId('permission-mode').textContent).toBe('always_ask');
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'use saved settings' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit.mock.calls[0]![0].executionOptions).toMatchObject({
    approvalMode: 'always_ask',
    thinkingEffort: 'high',
    speedPreference: 'stable'
  });
  act(() => {
    updateUserTaskDefaults({ permission: 'on_demand', thinking: 'low', speed: 'fast' });
  });
  expect(screen.getByTestId('permission-mode').textContent).toBe('on_demand');
  expect(loadSessionCapabilities('user', 'new').executionOptions).toEqual({});
  view.unmount();
  renderComposer(hookWith(submit));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: 'restore settings' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1]![0].executionOptions).toMatchObject({
    approvalMode: 'on_demand',
    thinkingEffort: 'low',
    speedPreference: 'fast'
  });
});

it('keeps explicit composer choices until starting a fresh conversation with current defaults', async () => {
  updateUserTaskDefaults({ permission: 'always_ask' });
  const view = renderWithProps(hookWith(okSubmit()), {
    renderSurface: ({ composer, startFresh }) => (
      <>
        <button onClick={startFresh}>fresh</button>
        {composer}
      </>
    )
  });
  fireEvent.click(screen.getByText('full-access'));
  expect(screen.getByTestId('permission-mode').textContent).toBe('full_access');
  act(() => {
    updateUserTaskDefaults({ permission: 'on_demand' });
  });
  expect(screen.getByTestId('permission-mode').textContent).toBe('full_access');
  expect(loadSessionCapabilities('user', 'new').executionOptions.approvalMode).toBe('full_access');
  fireEvent.click(screen.getByText('fresh'));
  expect(screen.getByTestId('permission-mode').textContent).toBe('on_demand');
  view.unmount();
  renderComposer(hookWith(okSubmit()));
  expect(screen.getByTestId('permission-mode').textContent).toBe('on_demand');
});

it.each(['ask', 'plan'] as const)(
  'sends directly to WorkBuddy with restored native %s mode and preserves native preferences',
  async (taskMode) => {
    externalCatalog.agents = [
      {
        provider: 'workbuddy',
        name: 'WorkBuddy',
        aliases: [],
        installed: true,
        available: true,
        state: 'available',
        message: '',
        installationUrl: '',
        authentication: 'configured'
      }
    ];
    localStorage.setItem(
      'keeco.session.capabilities.user.new',
      JSON.stringify({
        ...loadSessionCapabilities('user', 'new'),
        executionOptions: { taskMode, approvalMode: 'always_ask' }
      })
    );
    const submit = okSubmit();
    const view = renderWithProps(hookWith(submit), { agentId: 'external:workbuddy' });
    expect(screen.getByTestId('task-mode').textContent).toBe('execute');
    expect(screen.queryByRole('button', { name: '切换为执行' })).toBeNull();
    expect((screen.getByRole('button', { name: 'plan-task' }) as HTMLButtonElement).disabled).toBe(
      true
    );
    fireEvent.change(screen.getByLabelText('message'), {
      target: { value: '@WorkBuddy 你好，只回答，不修改文件' }
    });
    // Reload with the external selection: the native preference remains stored,
    // but cannot block delegation or alter the user's actual instruction.
    view.unmount();
    const restored = renderWithProps(hookWith(submit), { agentId: 'external:workbuddy' });
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
      '@WorkBuddy 你好，只回答，不修改文件'
    );
    fireEvent.click(screen.getByText('send'));
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: '@WorkBuddy 你好，只回答，不修改文件',
        externalAgent: 'workbuddy',
        executionOptions: { taskMode: 'execute', approvalMode: 'always_ask' }
      })
    );
    expect(loadSessionCapabilities('user', 'new').executionOptions).toMatchObject({
      taskMode,
      approvalMode: 'always_ask'
    });
    restored.rerenderWith({});
    expect(screen.getByTestId('task-mode').textContent).toBe(taskMode);
  }
);

it('offers only ready external agents and sends directly without a directory', async () => {
  externalCatalog.agents = [
    {
      provider: 'workbuddy',
      name: 'WorkBuddy',
      aliases: [],
      installed: true,
      available: true,
      state: 'available',
      message: '',
      installationUrl: '',
      authentication: 'configured'
    }
  ];
  externalCatalog.agents.push({
    ...externalCatalog.agents[0]!,
    provider: 'cursor',
    name: 'Cursor',
    available: false,
    state: 'authorization-required'
  });
  const submit = okSubmit();
  renderWithProps(hookWith(submit), {
    agentId: 'external:workbuddy',
    projectContext: { projectId: null, onChange: vi.fn(), onRestore: vi.fn() }
  });
  expect(screen.getByRole('button', { name: 'WorkBuddy' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Cursor' })).toBeNull();
  expect(screen.queryByRole('button', { name: '管理授权' })).toBeNull();
  expect(screen.queryByRole('button', { name: '授权并继续' })).toBeNull();
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '@WorkBuddy 你好' } });
  fireEvent.click(screen.getByText('send'));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ externalAgent: 'workbuddy' }));
  expect(submit.mock.calls[0]![0]).not.toHaveProperty('externalProjectGrantId');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('silently reuses the authorized directory in the current project', async () => {
  projectFolder.path = '/current/folder';
  try {
    externalCatalog.agents = [
      {
        provider: 'codex',
        name: 'Codex',
        aliases: [],
        installed: true,
        available: true,
        state: 'available',
        message: '',
        installationUrl: '',
        authentication: 'signed-in'
      }
    ];
    get.mockResolvedValue({ grant: { id: 'grant' } });
    const submit = vi.fn().mockResolvedValue({});
    renderWithProps(
      hookWith(submit, {
        session: {
          id: 'existing',
          title: '已有会话',
          projectId: 'target-project',
          lifecycle: 'active'
        }
      }),
      { scope: 'session:existing', agentId: 'external:codex' }
    );
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '检查项目文件' } });
    fireEvent.click(screen.getByText('send'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(get).toHaveBeenCalledWith('/api/v1/external-agents/codex/projects/active', {
        query: { sessionId: 'existing' }
      })
    );
    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ externalProjectGrantId: 'grant' })
    );
  } finally {
    projectFolder.path = undefined;
  }
});

describe('composer placeholder', () => {
  it('uses the concise default placeholder on a compact viewport', () => {
    viewport.compact = true;
    renderComposer(hookWith(okSubmit()));
    expect(screen.getByLabelText('message').getAttribute('placeholder')).toBe('输入消息或任务…');
  });
  it('uses the same placeholder on a wide viewport', () => {
    renderComposer(hookWith(okSubmit()));
    expect(screen.getByLabelText('message').getAttribute('placeholder')).toBe('输入消息或任务…');
  });
  it('keeps the locked and steer placeholder states unchanged on a compact viewport', async () => {
    viewport.compact = true;
    const lockedView = renderWithProps(hookWith(okSubmit()), { locked: true });
    expect(screen.getByLabelText('message').getAttribute('placeholder')).toBe('当前会话不可发送');
    lockedView.unmount();
    cleanup();
    // steer: a live run plus the immediate append mode switches the composer.
    setMessageAppendMode('immediate', 'user');
    renderComposer(hookWith(okSubmit(), { liveRun: { id: 'run-live-placeholder' } }));
    expect(screen.getByLabelText('message').getAttribute('placeholder')).toBe(
      '继续输入以追加到当前任务'
    );
  });
});

it.each([false, true])(
  'protects a fresh draft through asynchronous attachment restore (compact=%s)',
  async (compact) => {
    viewport.compact = compact;
    const attachment = {
      id: 'att_restore',
      name: 'previous.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 12,
      status: 'ready'
    };
    let finishRestore!: (value: typeof attachment) => void;
    attachmentsApi.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishRestore = resolve;
        })
    );
    localStorage.setItem(
      'keeco.session.attachments.user.new',
      JSON.stringify([
        {
          fileId: attachment.id,
          name: attachment.name,
          mimeType: attachment.mediaType,
          sizeBytes: 12
        }
      ])
    );
    const submit = okSubmit();
    const view = renderWithProps(hookWith(submit), { freshStartKey: 'new-navigation' });
    await waitFor(() => expect(attachmentsApi.get).toHaveBeenCalledWith('att_restore'));
    const input = screen.getByLabelText('message') as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    expect(JSON.parse(screen.getByTestId('composer-features').textContent!)).toMatchObject({
      model: false,
      agents: false,
      files: false,
      permission: false
    });
    expect(screen.queryByRole('listbox', { name: '技能' })).toBeNull();
    fireEvent.click(screen.getByText('send'));
    expect(submit).not.toHaveBeenCalled();
    await act(async () => finishRestore(attachment));
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: '请帮我整理今天的工作安排' } });
    view.rerenderWith({ freshStartKey: 'new-navigation' });
    expect(input.value).toBe('请帮我整理今天的工作安排');
    fireEvent.click(screen.getByText('send'));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({ text: '请帮我整理今天的工作安排', attachments: [] })
      )
    );
  }
);

it.each(['remove-pending', 'remove-failed', 'cancel-navigation'])(
  'keeps fresh preparation recoverable: %s',
  async (action) => {
    const attachment = {
      id: 'att_restore',
      name: 'previous.pdf',
      mediaType: 'application/pdf',
      sizeBytes: 12,
      status: 'ready'
    };
    let finish!: (value: typeof attachment) => void;
    let fail!: (error: Error) => void;
    attachmentsApi.get.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        })
    );
    localStorage.setItem(
      'keeco.session.attachments.user.new',
      JSON.stringify([
        {
          fileId: attachment.id,
          name: attachment.name,
          mimeType: attachment.mediaType,
          sizeBytes: 12
        }
      ])
    );
    const view = renderWithProps(hookWith(okSubmit()), { freshStartKey: 'new-navigation' });
    await waitFor(() => expect(attachmentsApi.get).toHaveBeenCalledWith('att_restore'));
    const input = screen.getByLabelText('message') as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    if (action === 'cancel-navigation') view.rerenderWith({});
    else {
      if (action === 'remove-failed') {
        await act(async () => fail(new Error('restore_failed')));
        await screen.findByText('previous.pdf:error');
      }
      const remove = screen.getByRole('button', {
        name: '移除附件 previous.pdf'
      }) as HTMLButtonElement;
      expect(remove.disabled).toBe(false);
      fireEvent.click(remove);
    }
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: '继续我自己的输入' } });
    if (action !== 'remove-failed') await act(async () => finish(attachment));
    expect(input.value).toBe('继续我自己的输入');
    if (action !== 'cancel-navigation') expect(screen.queryByText('previous.pdf:ready')).toBeNull();
  }
);

it('handles each new-conversation intent once and keeps ordinary restoration editable', async () => {
  let finish!: (value: unknown) => void;
  attachmentsApi.get.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  localStorage.setItem(
    'keeco.session.attachments.user.new',
    JSON.stringify([{ fileId: 'pending', name: 'old.txt', mimeType: 'text/plain', sizeBytes: 3 }])
  );
  const view = renderWithProps(hookWith(okSubmit()), {});
  await waitFor(() => expect(attachmentsApi.get).toHaveBeenCalledWith('pending'));
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  expect(input.disabled).toBe(false);
  fireEvent.change(input, { target: { value: '原草稿保留' } });
  await act(async () =>
    finish({
      id: 'pending',
      name: 'old.txt',
      mediaType: 'text/plain',
      sizeBytes: 3,
      status: 'ready'
    })
  );
  expect(input.value).toBe('原草稿保留');
  view.rerenderWith({ freshStartKey: 'first-navigation' });
  await waitFor(() => expect(input.disabled).toBe(false));
  expect(input.value).toBe('');
  fireEvent.change(input, { target: { value: '第一条新草稿' } });
  view.rerenderWith({ freshStartKey: 'first-navigation' });
  expect(input.value).toBe('第一条新草稿');
  view.rerenderWith({ freshStartKey: 'second-navigation' });
  await waitFor(() => expect(input.disabled).toBe(false));
  expect(input.value).toBe('');
  fireEvent.change(input, { target: { value: '第二条新草稿' } });
  view.rerenderWith({ freshStartKey: 'second-navigation' });
  expect(input.value).toBe('第二条新草稿');
});

it('composer contribution carries the latest complete draft and goal without submitting a message', async () => {
  localStorage.setItem(
    'keeco.session.capabilities.user.new',
    JSON.stringify({
      modelId: 'auto',
      goal: true,
      knowledgeBaseIds: [],
      plugins: [],
      executionOptions: {}
    })
  );
  let finish!: (value: { sessionId: string }) => void;
  const receipt = new Promise<{ sessionId: string }>((resolve) => {
    finish = resolve;
  });
  command.mockImplementation((path: string) =>
    path === '/api/v1/sessions' ? receipt : Promise.resolve({})
  );
  const submit = vi.fn();
  const contributions = [
    {
      key: 'notes',
      action: {
        label: '打开笔记',
        newSession: { title: '笔记', query: { notes: '1' } }
      }
    }
  ];
  renderWithProps(hookWith(submit), { contributions });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '开始时的草稿' } });
  fireEvent.click(screen.getByRole('button', { name: '打开笔记' }));
  expect(command.mock.calls.filter(([path]) => path === '/api/v1/sessions')).toHaveLength(1);
  expect((screen.getByRole('button', { name: '打开笔记' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '等待时继续编辑' } });
  fireEvent.click(screen.getByRole('button', { name: 'full-access' }));
  const sessionId = '0199a8ee-1111-7000-8000-000000000011';
  await act(async () => {
    finish({ sessionId });
    await receipt;
  });
  await waitFor(() =>
    expect(loadSessionCapabilities('user', `session:${sessionId}`).goal).toBe(true)
  );
  expect(
    loadSessionCapabilities('user', `session:${sessionId}`).executionOptions.approvalMode
  ).toBe('full_access');
  const target = JSON.parse(
    localStorage.getItem(`keeco.session.bundle.user.session:${sessionId}`)!
  );
  expect(target.values['keeco.session.draft']).toBe('等待时继续编辑');
  expect(submit).not.toHaveBeenCalled();
});

it('composer contribution ignores a late creation after leaving and returning to the same draft scope', async () => {
  let finish!: (value: { sessionId: string }) => void;
  const receipt = new Promise<{ sessionId: string }>((resolve) => {
    finish = resolve;
  });
  command.mockImplementation((path: string) =>
    path === '/api/v1/sessions' ? receipt : Promise.resolve({})
  );
  const contributions = [
    {
      key: 'notes',
      action: {
        label: '打开笔记',
        newSession: { title: '笔记', query: { notes: '1' } }
      }
    }
  ];
  const view = renderWithProps(hookWith(vi.fn()), { contributions });
  fireEvent.click(screen.getByRole('button', { name: '打开笔记' }));
  view.rerenderWith({ scope: 'project:another', contributions });
  view.rerenderWith({ scope: 'new', contributions });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '返回后的草稿' } });
  const sessionId = '0199a8ee-1111-7000-8000-000000000012';
  await act(async () => {
    finish({ sessionId });
    await receipt;
  });
  expect(localStorage.getItem(`keeco.session.bundle.user.session:${sessionId}`)).toBeNull();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('返回后的草稿');
  expect((screen.getByRole('button', { name: '打开笔记' }) as HTMLButtonElement).disabled).toBe(
    false
  );
});

const linkeeAssetId = '01a1e91c-84a8-7043-ae13-4ea6693db1e3';
const skillPackageUrl = `https://linkee.ac.cn/api/skills/package?id=${linkeeAssetId}&version=1.0.2`;
const skillPreviewPath = '/api/v1/skills/hub/public/preview';
const hubInstalledPath = '/api/v1/skills/hub/installed';
const hubInstallation = {
  acquisitionId: '019f0000-0000-7000-8000-000000000024',
  sourceKey: 'community',
  skillName: 'ai-research-radar',
  version: '1.0.2',
  revisionId: sealableSkill.latestRevisionId,
  skill: {
    ...sealableSkill,
    storeInstallationId: undefined,
    name: 'AI Research Radar',
    i18n: {
      defaultLocale: 'en-US',
      translations: { 'zh-CN': { name: 'AI 每日研究简报' } }
    }
  }
};

function mockHubInstallations(rows: (typeof hubInstallation)[]) {
  get.mockImplementation(async (path: string) =>
    path === hubInstalledPath ? { data: rows } : { items: [] }
  );
}

it.each(['receipt', 'instruction'])(
  'reviews a skill %s and uses the confirmed version on the next turn',
  async (source) => {
    const receiptId = '019f0000-0000-7000-8000-000000000024';
    const sessionId = '019f0000-0000-7000-8000-000000000025';
    const { id: skillId, latestRevisionId: revisionId } = sealableSkill;
    const review = {
      id: receiptId,
      status: 'previewed',
      installable: true,
      sourceKey: source === 'instruction' ? 'community' : 'public.https',
      remoteAssetId:
        source === 'instruction'
          ? linkeeAssetId
          : 'https://publisher.example/skill.zip#skills%2Fguide%2FSKILL.md',
      actualVersion: '1.0.2',
      findings: [{ code: 'skill_metadata', details: { name: 'AI 每日研究简报' } }]
    };
    get.mockImplementation(async (path: string) =>
      path.endsWith('/' + receiptId) ? { data: review } : { items: [] }
    );
    command.mockImplementation(async (path: string) => {
      if (path === skillPreviewPath)
        return {
          data: [
            {
              ...review,
              findings: [
                ...review.findings,
                {
                  code: 'instructions_only',
                  details: { current: 'macOS', supported: 'Linux / Windows' }
                }
              ],
              entryHead: '生成每日研究简报前请先配置订阅源。',
              files: [{ path: 'SKILL.md' }]
            }
          ]
        };
      if (!path.endsWith('/skills/hub/acquisitions')) throw Error('unexpected confirmation');
      skills.current = [
        { ...sealableSkill, storeInstallationId: undefined, availableRevisionIds: [revisionId] }
      ];
      return {
        data: [
          {
            ...review,
            status: 'installed',
            localSkillId: skillId,
            localRevisionId: revisionId,
            publicationDigest: 'digest'
          }
        ]
      };
    });
    act(() => setMessageAppendMode('immediate', 'user'));
    const submit = okSubmit();
    if (source === 'instruction') {
      auth.local = true;
      renderComposer(hookWith(submit));
      const text = `请下载并阅读这个技能：AI 每日研究简报（v1.0.2）。
文件地址：${skillPackageUrl}
先查看 SKILL.md 与所需依赖，说明适用场景和配置步骤，再协助我在当前 Agent 中安装使用。`;
      fireEvent.change(screen.getByLabelText('message'), { target: { value: text } });
      fireEvent.click(screen.getByText('send'));
      await screen.findByText('生成每日研究简报前请先配置订阅源。');
      expect(screen.getByText(/在 macOS 上仅安装 SKILL.md/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: '确认安装并在本会话使用' })).toBeNull();
      expect(command).toHaveBeenCalledWith(
        skillPreviewPath,
        { url: skillPackageUrl },
        expect.objectContaining({ signal: expect.anything() })
      );
      expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(text);
    } else {
      render(
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <ConfigProvider theme={{ token: { motion: false } }}>
            <MemoryRouter
              initialEntries={['/session/' + sessionId + '?skillAcquisition=' + receiptId]}
            >
              <SessionComposerAdapter
                session={hookWith(submit, {
                  session: { id: sessionId },
                  liveRun: { id: 'running' }
                })}
                scope={`session:${sessionId}`}
              />
            </MemoryRouter>
          </ConfigProvider>
        </QueryClientProvider>
      );
    }
    await screen.findByText('AI 每日研究简报');
    expect(command).not.toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions', expect.anything());
    fireEvent.click(
      screen.getByRole('button', {
        name: source === 'instruction' ? '仅安装 SKILL.md 指令' : '确认安装并在本会话使用'
      })
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(submit).not.toHaveBeenCalled();
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('');
    expect(command).toHaveBeenCalledWith('/api/v1/skills/hub/acquisitions', {
      acquisitionIds: [receiptId]
    });
    if (source === 'instruction') {
      mockHubInstallations([hubInstallation]);
      fireEvent.change(screen.getByLabelText('message'), { target: { value: '卸载刚安装的技能' } });
      fireEvent.click(screen.getByText('send'));
      await screen.findByText('卸载「AI 每日研究简报」？');
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(
        '卸载刚安装的技能'
      );
      expect(submit).not.toHaveBeenCalled();
    }
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '用刚装的技能继续' } });
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'advance', skills: [{ skillId, revisionId }] })
      )
    );
  }
);

it.each([
  '请卸载 AI 每日研究简报',
  '卸载 ai-research-radar',
  '/AI 每日研究简报 请卸载 AI 每日研究简报。'
])('uninstalls only the exact Hub skill after confirmation for %s', async (text) => {
  auth.local = true;
  const { skill } = hubInstallation;
  const other = { ...sealableSkill, id: '019f0000-0000-7000-8000-000000000012' };
  const keep = {
    skillId: other.id,
    revisionId: other.latestRevisionId,
    storeInstallationId: other.storeInstallationId
  };
  skills.current = [{ ...skill, name: 'AI 每日研究简报' }, other];
  const storageKey = 'keeco.session.skills.user.new';
  localStorage.setItem(
    storageKey,
    JSON.stringify([{ skillId: skill.id, revisionId: skill.latestRevisionId }, keep])
  );
  mockHubInstallations([
    hubInstallation,
    { ...hubInstallation, skill: { ...skill, id: other.id, status: 'archived' } }
  ]);
  command.mockResolvedValue({ data: { uninstalled: true } });
  const submit = okSubmit();
  renderComposer(hookWith(submit));
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.click(screen.getByText('send'));
  const confirm = await screen.findByRole('button', { name: '确认卸载' });
  expect(input.value).toBe(text);
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await screen.findByText('已卸载「AI 每日研究简报」。');
  expect(command).toHaveBeenCalledExactlyOnceWith(
    hubInstalledPath + '/' + skill.id + '/uninstall',
    {}
  );
  expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual([keep]);
  expect(input.value).toBe('');
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  ['卸载刚安装的技能', /无法确定刚安装的技能/],
  ['卸载 AI 每日', /未找到名称完全匹配/],
  ['卸载 ai-research-radar', /有多个同名社区技能/]
] as const)(
  'does not offer an ambiguous or unverified skill uninstall for %s',
  async (text, reason) => {
    mockHubInstallations([
      hubInstallation,
      {
        ...hubInstallation,
        acquisitionId: '019f0000-0000-7000-8000-000000000041',
        skill: { ...hubInstallation.skill, id: '019f0000-0000-7000-8000-000000000042' }
      }
    ]);
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: text } });
    fireEvent.click(screen.getByText('send'));
    await screen.findByText(reason);
    expect(screen.queryByRole('button', { name: '确认卸载' })).toBeNull();
    expect(command).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  }
);

it('sends an uninstall request that names no installed skill on the second attempt', async () => {
  mockHubInstallations([hubInstallation]);
  const submit = okSubmit();
  renderComposer(hookWith(submit));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '卸载微信' } });
  fireEvent.click(screen.getByText('send'));
  await screen.findByText(/未找到名称完全匹配/);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('send'));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: '卸载微信' }))
  );
});

it.each([
  ['changed', '技能安装已变化，请刷新后重试。'],
  ['forbidden', '当前账号没有卸载此技能的权限。']
])('preserves the draft on a %s Hub uninstall request', async (reason, message) => {
  mockHubInstallations([hubInstallation]);
  const submit = okSubmit();
  renderComposer(hookWith(submit));
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '卸载 ai-research-radar' } });
  fireEvent.click(screen.getByText('send'));
  const confirm = await screen.findByRole('button', { name: '确认卸载' });
  if (reason === 'changed') mockHubInstallations([]);
  else command.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
  fireEvent.click(confirm);
  await screen.findByText(message);
  expect(input.value).toBe('卸载 ai-research-radar');
  expect(command).toHaveBeenCalledTimes(reason === 'changed' ? 0 : 1);
  expect(submit).not.toHaveBeenCalled();
});

it('keeps the skill install request in the draft when package preview fails', async () => {
  auth.local = true;
  skills.current = [sealableSkill];
  const submit = okSubmit();
  const text = '请安装技能 ' + skillPackageUrl;
  renderComposer(hookWith(submit));
  await selectFirstSkill();
  command.mockRejectedValueOnce(new Error('技能包版本不存在'));
  fireEvent.change(screen.getByLabelText('message'), { target: { value: text } });
  fireEvent.click(screen.getByText('send'));
  await screen.findByText(/技能包版本不存在/);
  expect(command).toHaveBeenCalledWith(
    skillPreviewPath,
    { url: skillPackageUrl },
    expect.objectContaining({ signal: expect.anything() })
  );
  expect(submit).not.toHaveBeenCalled();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe(text);
});

it.each([
  '卸载 AI 每日研究简报会丢失聊天记录吗？',
  '这个链接里的技能有什么用？' + skillPackageUrl,
  `请下载并阅读这个技能：周报\n文件地址：${skillPackageUrl}\n先查看 SKILL.md 与所需依赖，暂时不要安装。`
])(
  'sends a question about the skill link or a read-only request without installing',
  async (text) => {
    auth.local = true;
    const submit = okSubmit();
    renderComposer(hookWith(submit));
    fireEvent.change(screen.getByLabelText('message'), { target: { value: text } });
    fireEvent.click(screen.getByText('send'));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text })));
    expect(command.mock.calls.some(([path]) => path === skillPreviewPath)).toBe(false);
  }
);

it.each(['queue', 'immediate'] as const)(
  'queues when waiting to start with no live run under %s append mode',
  async (mode) => {
    act(() => setMessageAppendMode(mode, 'user'));
    const submit = okSubmit();
    renderComposer(
      hookWith(submit, {
        liveRun: null,
        inputs: [{ id: 'in-1', inputSeq: '1', kind: 'advance', status: 'queued' }]
      })
    );
    fireEvent.change(screen.getByLabelText('message'), { target: { value: `等待队列-${mode}` } });
    expect(screen.getByTestId('submit-label').textContent).toBe('加入队列');
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith(
        expect.objectContaining({
          text: `等待队列-${mode}`,
          kind: 'queue',
          plugins: []
        })
      )
    );
  }
);

it('still routes typed creator decisions while an unrelated input is waiting to start', async () => {
  const submit = okSubmit();
  const onPluginHumanInput = vi.fn(async (text: string) => text.trim() === '确认发布');
  renderWithProps(
    hookWith(submit, {
      liveRun: null,
      inputs: [{ id: 'in-1', inputSeq: '1', kind: 'advance', status: 'accepted' }]
    }),
    { onPluginHumanInput }
  );
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '确认发布' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() => expect(onPluginHumanInput).toHaveBeenCalledExactlyOnceWith('确认发布'));
  expect(submit).not.toHaveBeenCalled();
});

it('queues what is typed while a task runs and offers no delivery switch', async () => {
  const submit = okSubmit();
  renderComposer(hookWith(submit, { liveRun: { runId: 'running' } }));
  expect(screen.queryByRole('group', { name: '发送方式' })).toBeNull();
  expect(screen.getByLabelText('message').getAttribute('placeholder')).toBe(
    '继续输入以排队后续修改'
  );
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '另一个任务' } });
  expect(screen.getByTestId('submit-label').textContent).toBe('加入队列');
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      // A queued send is an explicit queue admission, not an advance.
      expect.objectContaining({ text: '另一个任务', kind: 'queue' })
    )
  );
  await waitFor(() =>
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('')
  );
  expect(screen.queryByText(/已加入队列/)).toBeNull();
});

it('follows the immediate append setting and queues one send when the modifier reverses it', async () => {
  act(() => setMessageAppendMode('immediate', 'user'));
  const submit = okSubmit();
  renderComposer(hookWith(submit, { liveRun: { runId: 'running' } }));
  expect(screen.getByLabelText('message').getAttribute('placeholder')).toBe(
    '继续输入以追加到当前任务'
  );
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '补充条件' } });
  expect(screen.getByTestId('submit-label').textContent).toBe('追加到当前任务');
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ text: '补充条件', kind: 'steer' })
    )
  );
  await waitFor(() =>
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('')
  );
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '另一个任务' } });
  fireEvent.click(screen.getByRole('button', { name: 'send-modified' }));
  await waitFor(() =>
    expect(submit).toHaveBeenLastCalledWith(
      // The modifier's queue delivery is the same queue admission.
      expect.objectContaining({ text: '另一个任务', kind: 'queue' })
    )
  );
});

it('sends a draft now by queueing it first and then moving it ahead of the running task', async () => {
  const submit = vi.fn().mockResolvedValue({ ok: true, sessionId: 's1', inputId: 'input-now' });
  const sendQueued = vi.fn().mockResolvedValue(undefined);
  renderComposer({ ...hookWith(submit, { liveRun: { runId: 'running' } }), sendQueued });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '插队处理' } });
  fireEvent.click(screen.getByRole('button', { name: 'send-modified' }));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ text: '插队处理', kind: 'advance' })
    )
  );
  expect(sendQueued).toHaveBeenCalledExactlyOnceWith('input-now');
  await waitFor(() =>
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('')
  );
});

it('keeps the message queued and says so when the running task cannot yield to a send-now', async () => {
  const submit = vi.fn().mockResolvedValue({ ok: true, sessionId: 's1', inputId: 'input-now' });
  const sendQueued = vi.fn().mockRejectedValue(new Error('任务状态已变化'));
  renderComposer({ ...hookWith(submit, { liveRun: { runId: 'running' } }), sendQueued });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '插队处理' } });
  fireEvent.click(screen.getByRole('button', { name: 'send-modified' }));
  expect(await screen.findByText('消息已排队，当前任务未能停止。')).toBeTruthy();
  expect(sendQueued).toHaveBeenCalledExactlyOnceWith('input-now');
});

it('offers no reversed delivery without a running task', () => {
  renderComposer(hookWith(okSubmit()));
  expect(screen.queryByRole('button', { name: 'send-modified' })).toBeNull();
  expect(screen.getByLabelText('message').getAttribute('placeholder')).toBe('输入消息或任务…');
});

it.each(['finished', 'canceling', 'paused', 'locked'])(
  'keeps the draft and leaves steer mode when the task becomes %s',
  async (transition) => {
    act(() => setMessageAppendMode('immediate', 'user'));
    const submit = okSubmit();
    const session = hookWith(submit, { liveRun: { runId: 'run', status: 'running' } });
    const view = renderWithProps(session, {});
    fireEvent.change(screen.getByLabelText('message'), { target: { value: '保留这条补充' } });
    expect(screen.getByTestId('submit-label').textContent).toBe('追加到当前任务');
    if (transition === 'finished') session.state = { ...session.state, liveRun: null };
    if (transition === 'canceling')
      session.state = { ...session.state, liveRun: { runId: 'run', status: 'canceling' } };
    if (transition === 'paused')
      session.state = {
        ...session.state,
        session: { id: 's1', dispatchPaused: true } as NonNullable<typeof session.state.session>
      };
    view.rerenderWith({ locked: transition === 'locked' });
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('保留这条补充');
    if (transition === 'canceling') {
      expect(screen.getByTestId('submit-label').textContent).toBe('加入队列');
    }
    fireEvent.click(screen.getByRole('button', { name: 'send' }));
    if (transition === 'locked') {
      expect(submit).not.toHaveBeenCalled();
    } else {
      await waitFor(() =>
        expect(submit).toHaveBeenCalledWith(
          expect.objectContaining({
            text: '保留这条补充',
            kind: transition === 'canceling' ? 'queue' : 'advance'
          })
        )
      );
      expect(submit.mock.calls[0]?.[0]?.targetRunId).toBeUndefined();
    }
  }
);

it('retains a failed append for retry and does not clear edits made during submission', async () => {
  act(() => setMessageAppendMode('immediate', 'user'));
  let finish!: (result: { ok: boolean }) => void;
  const submit = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, error: '网络不可用，草稿已保留' })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
  const session = hookWith(submit, { liveRun: { runId: 'run', status: 'running' } });
  const view = renderWithProps(session, {});
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '原始补充' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  expect(await screen.findByText('网络不可用，草稿已保留')).toBeTruthy();
  expect(screen.getByTestId('submit-label').textContent).toBe('追加到当前任务');
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('原始补充');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  session.submitting = true;
  view.rerenderWith({});
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '发送期间的新草稿' } });
  await act(async () => finish({ ok: true }));
  session.submitting = false;
  view.rerenderWith({});
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('发送期间的新草稿');
  expect(screen.queryByText('网络不可用，草稿已保留')).toBeNull();
  expect(screen.getByTestId('submit-label').textContent).toBe('追加到当前任务');
});

it('keeps retained annotations with a queued draft and carries them on an append', () => {
  // Queue delivery cannot carry annotations: they stay in the composer.
  act(() => setMessageAppendMode('queue', 'user'));
  const queued = hookWith(okSubmit(), { ...openSessionState(), liveRun: { runId: 'run' } });
  renderWithDeliveryAnnotations(queued, [annotationMark]);
  expect(screen.getByText('目标标注仅随追加发送，当前保留在输入区。')).toBeTruthy();
  expect(screen.getByTestId('additional-content').textContent).toBe('false');
  expect(screen.getByRole('button', { name: 'send' }).hasAttribute('disabled')).toBe(true);
  cleanup();
  // An append carries them, even without prose of the user's own.
  renderWithAnnotations(queued, [annotationMark]);
  expect(screen.queryByText('目标标注仅随追加发送，当前保留在输入区。')).toBeNull();
  expect(screen.getByTestId('additional-content').textContent).toBe('true');
  expect(screen.getByRole('button', { name: 'send' }).hasAttribute('disabled')).toBe(false);
});

function renderWithDeliveryAnnotations(
  session: UseSessionViewResult,
  annotations: (typeof annotationMark)[]
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConfigProvider theme={{ token: { motion: false } }}>
        <MemoryRouter>
          <SessionComposerAdapter
            scope="session:s1"
            session={session}
            pendingAnnotations={annotations}
          />
        </MemoryRouter>
      </ConfigProvider>
    </QueryClientProvider>
  );
}

const queuedMessage = {
  id: 'q1',
  inputSeq: 2,
  kind: 'advance',
  status: 'queued',
  text: '十点出发',
  targetRunId: null,
  claim: null,
  blockedReason: null,
  createdAt: ''
} as const;

it('edits a queued message in the composer and replaces it where it is queued', async () => {
  const submit = okSubmit();
  const editQueued = vi.fn().mockResolvedValue(undefined);
  const onQueueEditSettled = vi.fn();
  const session = {
    ...hookWith(submit, { liveRun: { runId: 'run' }, inputs: [queuedMessage] }),
    editQueued
  };
  renderWithProps(session, { queueEditRequest: { inputId: 'q1', key: 1 }, onQueueEditSettled });
  const message = screen.getByLabelText('message') as HTMLTextAreaElement;
  expect(message.value).toBe('十点出发');
  expect(screen.getByText('正在编辑排队消息')).toBeTruthy();
  fireEvent.change(message, { target: { value: '十一点出发' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() => expect(editQueued).toHaveBeenCalledExactlyOnceWith('q1', '十一点出发'));
  expect(submit).not.toHaveBeenCalled();
  expect(onQueueEditSettled).toHaveBeenCalled();
  await waitFor(() =>
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('')
  );
  expect(screen.queryByText('正在编辑排队消息')).toBeNull();
});

it('keeps a refused edit in the composer, and a blank one cannot be sent', async () => {
  const editQueued = vi
    .fn()
    .mockRejectedValue(new Error('消息已开始处理，请查看会话中的最新状态。'));
  const session = {
    ...hookWith(okSubmit(), { liveRun: { runId: 'run' }, inputs: [queuedMessage] }),
    editQueued
  };
  renderWithProps(session, {
    queueEditRequest: { inputId: 'q1', key: 1 },
    onQueueEditSettled: vi.fn()
  });
  const message = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(message, { target: { value: '' } });
  expect(screen.getByRole('button', { name: 'send' }).hasAttribute('disabled')).toBe(true);
  fireEvent.change(message, { target: { value: '改过的内容' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  expect(await screen.findByText('消息已开始处理，请查看会话中的最新状态。')).toBeTruthy();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('改过的内容');
});

it('hands back the draft that was set aside when a queued edit is cancelled', async () => {
  const editQueued = vi.fn();
  const onQueueEditSettled = vi.fn();
  const session = {
    ...hookWith(okSubmit(), { liveRun: { runId: 'run' }, inputs: [queuedMessage] }),
    editQueued
  };
  const view = renderWithProps(session, {});
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '还没发的草稿' } });
  view.rerenderWith({ queueEditRequest: { inputId: 'q1', key: 1 }, onQueueEditSettled });
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('十点出发');
  fireEvent.click(screen.getByRole('button', { name: '取消编辑排队消息' }));
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('还没发的草稿');
  expect(screen.queryByText('正在编辑排队消息')).toBeNull();
  expect(editQueued).not.toHaveBeenCalled();
  expect(onQueueEditSettled).toHaveBeenCalled();
});

it('restores the unsent draft after saving a queued edit', async () => {
  const { loadSessionDraft } = await import('./sessionDraft');
  const submit = okSubmit();
  const editQueued = vi.fn().mockResolvedValue(undefined);
  const onQueueEditSettled = vi.fn();
  const scope = 'session:s1';
  const session = {
    ...hookWith(submit, {
      session: { id: 's1', lifecycle: 'open' },
      liveRun: { runId: 'run' },
      inputs: [queuedMessage]
    }),
    editQueued
  };
  const view = renderWithProps(session, { scope });
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '还没发的草稿' } });
  view.rerenderWith({ scope, queueEditRequest: { inputId: 'q1', key: 1 }, onQueueEditSettled });
  await screen.findByText('正在编辑排队消息');
  fireEvent.change(input, { target: { value: '十一点出发' } });
  const sendButton = screen.getByRole('button', { name: 'send' });
  fireEvent.click(sendButton);
  await waitFor(() => expect(onQueueEditSettled).toHaveBeenCalledOnce());

  expect(editQueued).toHaveBeenCalledExactlyOnceWith('q1', '十一点出发');
  expect(submit).not.toHaveBeenCalled();
  expect(input.value).toBe('还没发的草稿');
  expect(loadSessionDraft('user', scope)).toBe('还没发的草稿');
  expect(screen.queryByText('正在编辑排队消息')).toBeNull();
});

it('keeps the active queued edit when an earlier queued edit finishes', async () => {
  let finishEdit!: () => void;
  const editQueued = vi
    .fn()
    .mockImplementationOnce(() => new Promise<void>((resolve) => (finishEdit = resolve)))
    .mockResolvedValue(undefined);
  const secondQueuedMessage = { ...queuedMessage, id: 'q2', inputSeq: 3, text: '十二点到达' };
  const onQueueEditSettled = vi.fn();
  const session = {
    ...hookWith(okSubmit(), {
      liveRun: { runId: 'run' },
      inputs: [queuedMessage, secondQueuedMessage]
    }),
    editQueued
  };
  const view = renderWithProps(session, {});
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '还没发的草稿' } });
  view.rerenderWith({ queueEditRequest: { inputId: 'q1', key: 1 }, onQueueEditSettled });
  fireEvent.change(input, { target: { value: '十一点出发' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  expect(editQueued).toHaveBeenCalledExactlyOnceWith('q1', '十一点出发');
  view.rerenderWith({ queueEditRequest: { inputId: 'q2', key: 2 }, onQueueEditSettled });
  await act(async () => finishEdit());

  expect(input.value).toBe('十二点到达');
  expect(screen.getByText('正在编辑排队消息')).toBeTruthy();
  expect(onQueueEditSettled).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '一点到达' } });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() => expect(onQueueEditSettled).toHaveBeenCalledOnce());
  expect(editQueued).toHaveBeenLastCalledWith('q2', '一点到达');
  expect(input.value).toBe('还没发的草稿');
});

it('releases the editor when the message leaves the queue and keeps its text as a plain draft', async () => {
  const submit = okSubmit();
  const onQueueEditSettled = vi.fn();
  const session = {
    ...hookWith(submit, { liveRun: { runId: 'run' }, inputs: [queuedMessage] }),
    editQueued: vi.fn()
  };
  const view = renderWithProps(session, {
    queueEditRequest: { inputId: 'q1', key: 1 },
    onQueueEditSettled
  });
  expect(screen.getByText('正在编辑排队消息')).toBeTruthy();
  session.state = {
    ...session.state,
    inputs: [{ ...queuedMessage, status: 'attached' }]
  } as typeof session.state;
  view.rerenderWith({ queueEditRequest: { inputId: 'q1', key: 1 }, onQueueEditSettled });
  expect(screen.queryByText('正在编辑排队消息')).toBeNull();
  expect(onQueueEditSettled).toHaveBeenCalled();
  expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('十点出发');
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() =>
    expect(submit).toHaveBeenCalledWith(
      // The run is still live, so the resend is a queue admission.
      expect.objectContaining({ text: '十点出发', kind: 'queue' })
    )
  );
});

it('preserves the original stashed draft when switching between queued message edits', () => {
  const secondQueuedMessage = {
    ...queuedMessage,
    id: 'q2',
    inputSeq: 3,
    text: '十二点到达'
  } as const;
  const onQueueEditSettled = vi.fn();
  const session = {
    ...hookWith(okSubmit(), {
      liveRun: { runId: 'run' },
      inputs: [queuedMessage, secondQueuedMessage]
    }),
    editQueued: vi.fn()
  };
  const view = renderWithProps(session, {});
  const input = screen.getByLabelText('message') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: '还没发的草稿' } });
  view.rerenderWith({ queueEditRequest: { inputId: 'q1', key: 1 }, onQueueEditSettled });
  expect(input.value).toBe('十点出发');
  fireEvent.change(input, { target: { value: '十点半出发' } });
  view.rerenderWith({ queueEditRequest: { inputId: 'q2', key: 2 }, onQueueEditSettled });
  expect(input.value).toBe('十二点到达');
  fireEvent.click(screen.getByRole('button', { name: '取消编辑排队消息' }));
  expect(input.value).toBe('还没发的草稿');
});

it('blocks duplicate queued-edit submissions while an edit request is in flight', async () => {
  let finishEdit!: () => void;
  const editQueued = vi.fn().mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finishEdit = resolve;
      })
  );
  const session = {
    ...hookWith(okSubmit(), { liveRun: { runId: 'run' }, inputs: [queuedMessage] }),
    editQueued
  };
  renderWithProps(session, {
    queueEditRequest: { inputId: 'q1', key: 1 },
    onQueueEditSettled: vi.fn()
  });
  fireEvent.change(screen.getByLabelText('message'), { target: { value: '十一点出发' } });
  const sendButton = screen.getByRole('button', { name: 'send' });
  fireEvent.click(sendButton);
  fireEvent.click(sendButton);
  expect(editQueued).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(sendButton.hasAttribute('disabled')).toBe(true));
  expect(screen.getByRole('button', { name: '取消编辑排队消息' }).hasAttribute('disabled')).toBe(
    true
  );
  finishEdit();
  await waitFor(() =>
    expect((screen.getByLabelText('message') as HTMLTextAreaElement).value).toBe('')
  );
});

it('does not leak a failed queued-edit error after switching to another session scope', async () => {
  let failEdit!: (error: Error) => void;
  const editQueued = vi.fn().mockImplementation(
    () =>
      new Promise<void>((_resolve, reject) => {
        failEdit = reject;
      })
  );
  const session = {
    ...hookWith(okSubmit(), {
      ...openSessionState('one'),
      liveRun: { runId: 'run' },
      inputs: [queuedMessage]
    }),
    editQueued
  };
  const view = renderWithProps(session, {
    scope: 'session:one',
    queueEditRequest: { inputId: 'q1', key: 1 },
    onQueueEditSettled: vi.fn()
  });
  fireEvent.click(screen.getByRole('button', { name: 'send' }));
  await waitFor(() => expect(editQueued).toHaveBeenCalledTimes(1));
  view.rerenderWith({ scope: 'session:two' });
  await act(async () => {
    failEdit(new Error('旧会话编辑失败'));
    await Promise.resolve();
  });
  expect(screen.queryByText('旧会话编辑失败')).toBeNull();
});

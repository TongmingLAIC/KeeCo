import {
  createContext,
  useContext,
  useMemo,
  type ComponentType,
  type ReactNode,
  type RefObject
} from 'react';
import type { SessionDocumentReference } from '@keeco/contracts';

/**
 * Composer skill selections retain the original store installation pin —
 * the server re-verifies the revision on every admission, so a stale pair is
 * refused, never silently upgraded. Same wire limits as the submit schema.
 */
export type SessionSkillSelection = {
  skillId: string;
  revisionId: string;
  /** Store acquisitions retain their installation. Standard plugins authorize the exact domain revision. */
  storeInstallationId?: string;
  storeInstallationRevisionId?: string;
};

export interface SessionPluginDraft {
  pluginId: string;
  value: unknown;
}

export interface ComposerStorage {
  read(): SessionPluginDraft | undefined;
  write(draft?: SessionPluginDraft): void;
  readReferences(): SessionDocumentReference[];
  writeReferences(references: SessionDocumentReference[]): void;
}

export interface ComposerInputActions {
  text(): string;
  replace(text: string): void;
  append(text: string): void;
  focus(): void;
  notice(message?: string): void;
}

export interface ComposerIntegrationProps {
  storage: ComposerStorage;
  operationScope: string;
  remote: boolean;
  revoked: boolean;
  external: boolean;
  submitting: boolean;
  input: RefObject<ComposerInputActions | null>;
  children(binding: ComposerBinding): ReactNode;
}

export interface PreparedComposerDraft {
  references?: SessionDocumentReference[];
  attachments?: { fileId: string; name: string; sizeBytes: number; mimeType: string }[];
}

export interface ComposerBinding {
  pluginId: string;
  prefill?(value: unknown): string | undefined;
  documentReferences?: SessionDocumentReference[];
  pluginDisabledReason?: string;
  goalDisabledReason?: string;
  draft?: {
    value: unknown;
    prepare(signal: AbortSignal): Promise<PreparedComposerDraft>;
    retryMessage: string;
    preparationError: string;
    validate(context: {
      reviewedPlan: boolean;
      locked: boolean;
      agentId?: string;
      nativeHistory: boolean;
      plugins: boolean;
      goalMode: boolean;
      command: boolean;
      steer: boolean;
      plan: boolean;
    }): string | undefined;
  };
  feedback?: {
    active: boolean;
    runId: string;
    placeholder: string;
    unavailable: string;
    format(text: string): string;
    render(canSend: boolean): ReactNode;
  };
  review?: ReactNode;
  renderDraft?(preparing: boolean): ReactNode;
  renderControls?(context: {
    nativeHistory: boolean;
    locked: boolean;
    canStage: boolean;
    agentId?: string;
    useDefaultAgent(): void;
  }): ReactNode;
  validate?(agentId?: string): string | undefined;
  beforeSubmit?(signal: AbortSignal): Promise<void>;
  rollback?(): void;
  accepted?(active: boolean): void;
  reset?(): void;
}

type Integration = ComponentType<ComposerIntegrationProps>;
const Integrations = createContext<readonly Integration[]>([]);

export function SessionComposerIntegrationProvider({
  integration,
  children
}: {
  integration: Integration;
  children: ReactNode;
}) {
  const parent = useContext(Integrations);
  const integrations = useMemo(() => [...parent, integration], [parent, integration]);
  return <Integrations.Provider value={integrations}>{children}</Integrations.Provider>;
}

export function SessionComposerIntegrations({
  children,
  ...props
}: Omit<ComposerIntegrationProps, 'children'> & {
  children(bindings: ComposerBinding[]): ReactNode;
}) {
  const integrations = useContext(Integrations);
  function render(bindings: ComposerBinding[]): ReactNode {
    const Integration = integrations[bindings.length];
    return Integration ? (
      <Integration {...props}>{(binding) => render([...bindings, binding])}</Integration>
    ) : (
      children(bindings)
    );
  }
  return render([]);
}

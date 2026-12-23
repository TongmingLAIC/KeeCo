import type {
  ProjectExecutionRecord as CodeExecutionRecord,
  ProjectCommandResult as CodeCommandResult
} from '@keeco/contracts';
export type { CodeCommandResult };
export interface DependencyInputs {
  root: string;
  packageJson: Uint8Array;
  lockfile: Uint8Array;
}
export interface DependencyArchive {
  integrity: string;
  bytes: Uint8Array;
}
export interface DependencyPlan {
  root: string;
  packageDigest: string;
  lockDigest: string;
  digest: string;
  packages: readonly { integrity: string; url: string }[];
}
export interface ProjectDependencySnapshot extends Omit<DependencyPlan, 'packages'> {
  archives: readonly DependencyArchive[];
}
export interface ProjectDependencyRuntimePort {
  inspect(input: DependencyInputs): DependencyPlan;
  bind(
    input: DependencyInputs & { archives: readonly DependencyArchive[] }
  ): ProjectDependencySnapshot;
  download(input: {
    tenantId: string;
    plan: DependencyPlan;
    signal: AbortSignal;
    validate(): Promise<void>;
  }): Promise<readonly DependencyArchive[]>;
  close(): Promise<void>;
}
/** Injected by the trusted composition root. No plugin may fall back to host execution. */
export interface CodeSandboxPort {
  readonly backend?: CodeExecutionRecord['sandboxBackend'];
  recover(directory: string, backend?: CodeExecutionRecord['sandboxBackend']): Promise<void>;
  run(input: {
    directory: string;
    command: string[];
    cwd: string;
    timeoutMs: number;
    signal: AbortSignal;
    expectedSourceDigest?: string;
    dependencies?: ProjectDependencySnapshot;
  }): Promise<CodeCommandResult>;
}

export type LocalSandboxReadiness =
  | { ready: true; imageId: string }
  | {
      ready: false;
      code:
        | 'checking'
        | 'native_unavailable'
        | 'native_unsupported'
        | 'docker_missing'
        | 'docker_unavailable'
        | 'image_unavailable'
        | 'closed';
      message: string;
    };
export interface LocalSandboxReadinessOwner {
  refresh(force?: boolean): Promise<LocalSandboxReadiness>;
  capabilityAvailability(id: string): { registered?: false; unavailableReason?: string };
  close(): void;
}
declare module '@keeco/cordis' {
  interface Context {
    codingSandbox: CodeSandboxPort & { readiness: LocalSandboxReadinessOwner };
  }
}

import type { EngineStatement, EngineValue } from '@keeco/storage/driver';

/** A lifetime the host revokes once; it never becomes active again. */
export interface CommitLifecycle {
  readonly active: boolean;
  onDispose(callback: () => void): () => void;
}

/**
 * Every statement that `task`, or anything it starts, issues on the host's
 * database, a statement outside any transaction included, commits only while
 * `lifecycle` is active, judged at that commit. Revocation is synchronous and
 * holds for work `task` left running; `task` rejects when it ends revoked.
 */
export type LifecycleCommitFence = <T>(
  lifecycle: CommitLifecycle,
  task: () => Promise<T>
) => Promise<T>;

/** A SELECT whose `expectRows` must hold; `beforeCommit` repeats it as the last statement of the commit. */
export type CommitGuard = EngineStatement & { readonly beforeCommit?: true };

/**
 * Every statement that `task`, or anything it starts, issues on the host's
 * database, a statement outside any transaction included, commits only while
 * every guard returns its expected rows in that same transaction.
 */
export type GuardCommitFence = <T>(
  guards: readonly CommitGuard[],
  task: () => Promise<T>
) => Promise<T>;

interface FencingDriver {
  withLifecycleCommitGuard?<T>(lifecycle: CommitLifecycle, task: () => Promise<T>): Promise<T>;
  withCommitGuard?<T>(
    guards: readonly {
      sql: string;
      params?: EngineValue[];
      expectRows?: number;
      beforeCommit?: true;
    }[],
    task: () => Promise<T>
  ): Promise<T>;
}

/** The fences a local database driver enforces itself; one it lacks stays absent and its users refuse. */
export function driverCommitFences(driver: FencingDriver): {
  lifecycle?: LifecycleCommitFence;
  guards?: GuardCommitFence;
} {
  const lifecycle = driver.withLifecycleCommitGuard;
  const guarded = driver.withCommitGuard;
  return {
    ...(lifecycle && {
      lifecycle: <T>(scope: CommitLifecycle, task: () => Promise<T>) =>
        lifecycle.call(driver, scope, task) as Promise<T>
    }),
    ...(guarded && {
      guards: <T>(guards: readonly CommitGuard[], task: () => Promise<T>) =>
        guarded.call(
          driver,
          guards.map(({ params, ...guard }) => ({
            ...guard,
            ...(params && { params: [...params] })
          })),
          task
        ) as Promise<T>
    })
  };
}

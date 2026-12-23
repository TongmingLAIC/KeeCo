/** The Node worker needs OS launch paths, never Git credentials or configuration. */
export function repositoryWorkerEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    PATH: env.PATH,
    SystemRoot: env.SystemRoot,
    TMPDIR: env.TMPDIR,
    TMP: env.TMP,
    TEMP: env.TEMP
  };
}

/** Environment is an explicit private IPC payload, never inherited by Git. */
export function isRepositoryGitEnvironment(value: unknown): value is Record<string, string> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([key, entry]) =>
        /^[A-Za-z_][A-Za-z_0-9]*$/.test(key) && typeof entry === 'string' && !entry.includes('\0')
    )
  );
}

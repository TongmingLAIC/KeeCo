/**
 * Neutral error vocabulary of the projects owner (portability slice, phase
 * 5b 2026-10-23).
 *
 * `ProjectError` previously lived in `projects-pg.ts`, which drags `pg` and
 * `node:crypto` into any SQLite-only closure. The class moved here unchanged
 * (same name, same codes, same messages); `projects-pg.ts` re-exports it so
 * every existing import path keeps the SAME class object.
 */

export class ProjectError extends Error {
  constructor(
    readonly code:
      | 'project_denied'
      | 'project_conflict'
      | 'project_busy'
      | 'project_unavailable'
      | 'project_environment_invalid'
      | 'project_archived'
      | 'project_file_invalid_path'
      | 'project_file_not_found'
      | 'project_file_exists'
      | 'project_file_version_conflict'
      | 'project_file_edit_no_match'
      | 'project_file_edit_ambiguous'
      | 'project_file_too_large'
      | 'project_file_quota',
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}

/** The reviewed precondition failed before Git was asked to mutate the repository. */
export class ProjectGitPreconditionError extends ProjectError {
  constructor(message: string) {
    super('project_conflict', message);
  }
}

/** A refused file change whose target was never modified by this call. */
export class ProjectFilePreconditionError extends ProjectError {
  constructor(
    message = '文件已被其他操作修改，请重新读取后再编辑。',
    code: ProjectError['code'] = 'project_file_version_conflict'
  ) {
    super(code, message);
  }
}

/** A local mutation started applying and then failed; its target must be inspected before a retry. */
export class ProjectEffectUnconfirmedError extends ProjectError {}

/** Wraps a failure raised after a mutation began applying, keeping its code and message. */
export function unconfirmedEffect(reason: unknown): ProjectEffectUnconfirmedError {
  if (reason instanceof ProjectEffectUnconfirmedError) return reason;
  return new ProjectEffectUnconfirmedError(
    reason instanceof ProjectError ? reason.code : 'project_conflict',
    reason instanceof Error ? reason.message : '操作已开始但未能完成，请检查项目文件后再试。',
    { cause: reason }
  );
}

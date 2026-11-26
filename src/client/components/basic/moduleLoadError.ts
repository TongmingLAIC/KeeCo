/**
 * Canonical detection of lazily imported module load failures.
 *
 * Browsers and bundlers report these with different shapes: Chrome throws
 * "Failed to fetch dynamically imported module", Firefox/Safari "Importing a
 * module script failed", and the bundler preload helper "Unable to preload
 * CSS for …" when a chunk's stylesheet cannot load. The usual cause is a
 * redeploy that removed the previous build's hashed assets while a page from
 * that build stayed open, so every consumer treats these as recoverable by
 * reloading into the current build. Keep this list in one place — both error
 * boundaries must recognize the same shapes or recovery depends on which
 * boundary happens to catch the error.
 */
const MODULE_LOAD_ERROR =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS for |Loading (?:CSS )?chunk .+ failed/i;

export function isModuleLoadError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  return MODULE_LOAD_ERROR.test(message);
}

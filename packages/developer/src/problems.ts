export interface Place {
  /** Relative to the project folder. */
  path: string;
  line?: number;
  column?: number;
}
/** An `error` stops the project from running. A `warning` is worth reading and may be deliberate. */
export interface ProjectProblem extends Partial<Place> {
  severity: 'error' | 'warning';
  code: string;
  /** The file, package, capability or operation the problem is about. */
  subject: string;
  message: string;
}
export interface ProjectFile {
  path: string;
  content: Uint8Array;
}
export const textOf = (file: ProjectFile) => new TextDecoder().decode(file.content);

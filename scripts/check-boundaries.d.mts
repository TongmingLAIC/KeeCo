export interface BoundaryViolation {
  file: string;
  line: number;
  rule: string;
  message: string;
}

export interface BoundaryResult {
  violations: BoundaryViolation[];
  frameworkDependencies: Array<{
    file: string;
    line: number;
    specifier: string;
    kind: string;
    symbols: string[];
    scope: string;
    access: string;
  }>;
  pluginRemovals: Array<{
    owner: string;
    rebuiltSlots: string[];
    removedExports: string[];
    emptiedSlots: string[];
    optional: Array<{
      file: string;
      line: number;
      consumer: string;
      capability: string;
      kind: 'optional';
    }>;
    regenerated: Array<{ file: string; line: number; capability: string }>;
    blockers: Array<{
      file: string;
      line: number;
      consumer: string;
      capability: string;
      kind: 'required' | 'lazy' | 'type' | 'build';
    }>;
  }>;
  pluginDependencies: Array<{
    consumer: string;
    symbols: string[];
    capability: string;
    providers: string[];
    binding: 'service' | 'contributions' | 'workspace';
    kind: 'required' | 'optional' | 'type' | 'lazy';
    file: string;
    line: number;
  }>;
  matchedKnown: string[];
  stats: {
    graphFiles: number;
    contractsClosure: number;
    clientClosure: number;
  };
  isNew: (violation: BoundaryViolation) => boolean;
}

export declare const KNOWN_VIOLATIONS: ReadonlyArray<{
  match: string;
  owner: string;
  reason: string;
}>;

export declare function runBoundaryCheck(
  rootDir: string,
  options?: { checkKnownViolations?: boolean }
): Promise<BoundaryResult>;

export declare function renderViolation(violation: BoundaryViolation): string;

export type PublishTarget =
  | { kind: 'skills'; skillId: string }
  | {
      kind: 'plugins' | 'agents';
      sourceId?: string;
      name: string;
      key: string;
      version: string | null;
      summary: string;
    };

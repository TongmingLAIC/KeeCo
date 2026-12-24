export interface SessionTargetAnnotationMark {
  resourceId: string;
  targetRef: string;
  observationId: string;
  revision: number;
  transformRevision?: number;
  note?: string;
  targetName?: string;
}

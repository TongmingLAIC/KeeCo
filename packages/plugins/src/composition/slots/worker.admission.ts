export interface WorkerAdmission {
  (facilities: {
    database: boolean;
    artifacts: boolean;
    browserUse: boolean;
    computerUse: boolean;
  }): readonly string[];
}

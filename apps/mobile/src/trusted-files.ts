/** Native byte I/O only; paths, metadata and publication remain owner controlled. */
export interface TrustedFileFacility {
  call(
    operation:
      | 'begin'
      | 'append'
      | 'inspect'
      | 'commit'
      | 'read-open'
      | 'read'
      | 'read-close'
      | 'delete'
      | 'discard'
      | 'list'
      | 'info'
      | 'workspace.supported'
      | 'workspace.prepare'
      | 'workspace.discard'
      | 'dispose',
    payload: string
  ): string;
}

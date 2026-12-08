export interface DirectoryDrag<Entry, Destination> {
  active: boolean;
  busy: boolean;
  start(entries: readonly Entry[], transfer: DataTransfer): boolean;
  end(): void;
  canDrop(destination: Destination, transfer?: DataTransfer): boolean;
  drop(destination: Destination, transfer: DataTransfer): boolean;
}

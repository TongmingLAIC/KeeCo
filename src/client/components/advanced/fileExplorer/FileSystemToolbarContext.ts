import { createContext } from 'react';

/** A null value means the workbench toolbar is still mounting. */
export const FileSystemToolbarContext = createContext<HTMLElement | null | undefined>(undefined);

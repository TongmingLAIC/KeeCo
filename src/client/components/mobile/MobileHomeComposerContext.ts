import { createContext } from 'react';

export const MobileHomeComposerContext = createContext(false);
export const MobileComposerDraftTarget = createContext<HTMLDivElement | null>(null);
export const MobileComposerPrimaryActionContext = createContext(false);

import { createContext } from 'react';

export const MobileHomeComposerContext = createContext<boolean | 'home'>(false);
export const MobileComposerDraftTarget = createContext<HTMLDivElement | null>(null);
export const MobileComposerPrimaryActionContext = createContext(false);

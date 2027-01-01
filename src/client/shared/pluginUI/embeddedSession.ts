import { createContext, useContext, type ReactNode } from 'react';

export interface EmbeddedConversation {
  profile?: { name: string; avatarUrl: string };
  greeting: string;
  onAdmissionBlocked: (blocked: boolean) => void;
  heading: ReactNode;
  scrollIntro?: ReactNode;
}

export type EmbeddedSessionRenderer = (id: string, conversation: EmbeddedConversation) => ReactNode;
export const EmbeddedSessionContext = createContext<EmbeddedSessionRenderer | null>(null);

export function useEmbeddedSession() {
  const session = useContext(EmbeddedSessionContext);
  if (!session) throw new Error('嵌入会话需要会话布局');
  return session;
}

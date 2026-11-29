import { createContext, useContext, type ReactNode } from 'react';
import type { InviteCoordinator } from '../core/invite/InviteCoordinator';

const SessionContext = createContext<InviteCoordinator | null>(null);

export function SessionProvider({
  controller,
  children,
}: {
  controller: InviteCoordinator;
  children: ReactNode;
}) {
  return <SessionContext.Provider value={controller}>{children}</SessionContext.Provider>;
}

/** UI calls the imperative core through this hook — it never touches live objects directly. What it
 *  returns is the coordinator (core/invite/InviteCoordinator.ts), which takes every SessionController
 *  call and passes it to the session on screen. */
export function useSession(): InviteCoordinator {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used within <SessionProvider>');
  return ctx;
}

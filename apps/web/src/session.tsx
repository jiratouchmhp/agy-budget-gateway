import { createContext, useContext } from 'react';
import type {
  AuthMethod,
  HierarchyTreeResponse,
  InboxCounts,
  OpsCapabilities,
  PortalWhoAmIResponse,
  PublicLoginMethodsResponse,
  RolePermissionMatrixEntry,
  UserRole,
} from '@agy/shared';
import type { HealthResponse } from './api/client';
import type { AccessContext } from './routes';

/** Who is signed in, what they may do, and the data every page shares. Loaded once by the app. */
export interface Session {
  capabilities: OpsCapabilities;
  whoAmI: PortalWhoAmIResponse;
  health: HealthResponse | null;
  /** Public sign-in posture & enabled OIDC/SAML providers from `/api/v1/auth/methods`. */
  authMethods: PublicLoginMethodsResponse | null;
  /** Authentication method that established the current session, if known. */
  authMethod: AuthMethod | null;
  /** Whether local platform email/password authentication is currently enabled. */
  localAuthEnabled: boolean;
  /** The role in effect. Local development without sign-in behaves as an org admin. */
  role: UserRole | null;
  can: RolePermissionMatrixEntry;
  access: AccessContext;
  userId: string | null;
  email: string | null;
  teamId: string | null;
  buId: string | null;

  /** Units and teams without people. `null` while loading. Call `reloadTree` after changing one. */
  tree: HierarchyTreeResponse | null;
  treeError: string | null;
  reloadTree: () => Promise<void>;

  /** Open Inbox items for this person. `null` until the first load. */
  inboxCounts: InboxCounts | null;
  refreshInbox: () => void;

  /** Loads capabilities, auth methods, and the signed-in person again, for example after a settings change. */
  refresh: () => Promise<void>;

  setupFinished: boolean;
  /** Opens the setup wizard. `null` for people who may not run it. */
  openSetup: (() => void) | null;
  /** Clears the "setup finished" mark and opens the wizard again. `null` for people who may not. */
  restartSetup: (() => Promise<void>) | null;
}

export const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside the signed-in app');
  return value;
}

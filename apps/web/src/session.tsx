import {
  createContext,
  createElement,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type {
  AuthMethod,
  AuthMode,
  DisplayCurrency,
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
import {
  getActiveDisplayCurrency,
  normalizeDisplayCurrency,
  setActiveDisplayCurrency,
  subscribeDisplayCurrency,
  type DisplayCurrencyState,
} from './utils/format';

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

/** React context mirroring the active organization display currency so memoized views re-render on change. */
export const DisplayCurrencyContext = createContext<DisplayCurrencyState | null>(null);

const managedDisplayCurrencyValues = new WeakSet<DisplayCurrencyState>();

export function DisplayCurrencyProvider({
  currency,
  rate,
  children,
}: {
  currency?: DisplayCurrency | string | null;
  rate?: number | null;
  children: ReactNode;
}) {
  const normalized = normalizeDisplayCurrency(currency, rate);
  const syncedRef = useRef<DisplayCurrencyState | null>(null);
  const propsChanged =
    syncedRef.current === null ||
    syncedRef.current.currency !== normalized.currency ||
    syncedRef.current.rate !== normalized.rate;
  if (propsChanged) {
    const active = getActiveDisplayCurrency();
    if (active.currency !== normalized.currency || active.rate !== normalized.rate) {
      setActiveDisplayCurrency(normalized.currency, normalized.rate);
    }
    syncedRef.current = normalized;
  }
  const value = useMemo<DisplayCurrencyState>(() => {
    const next: DisplayCurrencyState = { currency: normalized.currency, rate: normalized.rate };
    managedDisplayCurrencyValues.add(next);
    return next;
  }, [normalized.currency, normalized.rate]);
  return createElement(DisplayCurrencyContext.Provider, { value }, children);
}

/** Reads the active organization display currency, reacting to both provider context and imperative store updates. */
export function useDisplayCurrency(): DisplayCurrencyState {
  const fromContext = useContext(DisplayCurrencyContext);
  const fromStore = useSyncExternalStore(
    subscribeDisplayCurrency,
    getActiveDisplayCurrency,
    getActiveDisplayCurrency,
  );
  if (!fromContext) return fromStore;
  if (!managedDisplayCurrencyValues.has(fromContext)) return fromContext;
  if (fromStore.currency !== fromContext.currency || fromStore.rate !== fromContext.rate) {
    return fromStore;
  }
  return fromContext;
}

export interface SessionIdentity {
  authenticated: boolean;
  userId: string | null;
  email?: string | null;
}

/**
 * Returns true when session-scoped derived state (`tree`, `inboxCounts`, hierarchy request cache)
 * must be cleared after passive session expiry or a user identity switch.
 */
export function shouldResetSessionDerivedState(
  previous: SessionIdentity | null,
  next: SessionIdentity,
): boolean {
  if (!next.authenticated) return true;
  if (!previous) return false;
  if (!previous.authenticated || previous.userId !== next.userId) return true;
  return (previous.email ?? null) !== (next.email ?? null);
}

export interface CoalescedLoaderOptions {
  /** Start a fresh request instead of joining an existing one, ignoring any superseded in-flight result. */
  force?: boolean;
}

export interface CoalescedLoader<TArgs extends unknown[]> {
  run: (...args: [...TArgs, CoalescedLoaderOptions?]) => Promise<void>;
  isCurrent: (generation: number) => boolean;
}

/**
 * Coalesces concurrent non-forced `load()` calls (such as parallel 401 expiry bursts) onto a single
 * in-flight promise, while letting forced reloads (sign-in / sign-out) supersede stale responses.
 */
export function createCoalescedLoader<TArgs extends unknown[]>(
  execute: (generation: number, ...args: TArgs) => Promise<void>,
): CoalescedLoader<TArgs> {
  let inFlight: Promise<void> | null = null;
  let activeGeneration = 0;

  return {
    isCurrent: (generation: number) => generation === activeGeneration,
    run: (...rawArgs: [...TArgs, CoalescedLoaderOptions?]) => {
      const maybeOpts = rawArgs[rawArgs.length - 1];
      const hasOpts =
        typeof maybeOpts === 'object' &&
        maybeOpts !== null &&
        !Array.isArray(maybeOpts) &&
        'force' in maybeOpts;
      const options = hasOpts ? (maybeOpts as CoalescedLoaderOptions) : undefined;
      const args = (hasOpts ? rawArgs.slice(0, -1) : rawArgs) as unknown as TArgs;

      if (!options?.force && inFlight) {
        return inFlight;
      }

      const generation = ++activeGeneration;
      let started: Promise<void>;
      try {
        started = Promise.resolve(execute(generation, ...args));
      } catch (err) {
        started = Promise.reject(err);
      }
      const promise = started.finally(() => {
        if (inFlight === promise) {
          inFlight = null;
        }
      });
      inFlight = promise;
      return promise;
    },
  };
}

/** True only when no user role is present in open local-development mode (`dev_open`). */
export function isDevOpenAdmin(role: UserRole | null, authMode?: AuthMode | string | null): boolean {
  return role === null && authMode === 'dev_open';
}

/** Aligned admin role check that avoids treating an arbitrary `null` role as admin outside `dev_open`. */
export function hasAdminRole(role: UserRole | null, authMode?: AuthMode | string | null): boolean {
  return role === 'org_admin' || role === 'bu_admin' || isDevOpenAdmin(role, authMode);
}

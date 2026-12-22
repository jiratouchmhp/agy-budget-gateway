import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  normalizeRoute,
  parseRoute,
  routeHref,
  sameRoute,
  translateOldAddress,
  withStickyScope,
  type Route,
  type RouteInput,
  type RouteParams,
} from './routes';

export interface NavigateOptions {
  /** Replace the current history entry instead of adding one. Use it for filters people adjust quickly. */
  replace?: boolean;
}

export interface RouterValue {
  /** `null` until the app knows who is signed in and can choose a start page. */
  route: Route | null;
  navigate: (to: RouteInput, options?: NavigateOptions) => void;
  /** Changes filters on the current screen. Pass `undefined` to clear one. */
  setParams: (
    patch: { [K in keyof RouteParams]: string | undefined },
    options?: NavigateOptions,
  ) => void;
}

const RouterContext = createContext<RouterValue | null>(null);

function readLocation(): Route | null {
  const { pathname, search, hash } = window.location;
  return parseRoute(pathname, search) ?? translateOldAddress(search, hash);
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<Route | null>(readLocation);
  const routeRef = useRef(route);
  routeRef.current = route;

  // Rewrite an old or non-canonical address once, in place, so Back does not return to it.
  useEffect(() => {
    const current = routeRef.current;
    if (!current) return;
    const { pathname, search, hash } = window.location;
    const parsed = parseRoute(pathname, search);
    const canonical = routeHref(current);
    if (!parsed) {
      window.history.replaceState({}, '', canonical);
    } else if (`${pathname}${search}` !== canonical) {
      window.history.replaceState({}, '', `${canonical}${hash}`);
    }
  }, []);

  useEffect(() => {
    const onPopState = () => setRoute(readLocation());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((to: RouteInput, options?: NavigateOptions) => {
    const from = routeRef.current;
    const next = normalizeRoute(from ? withStickyScope(from, to) : to);
    if (from && sameRoute(from, next)) return;
    window.history[options?.replace ? 'replaceState' : 'pushState']({}, '', routeHref(next));
    routeRef.current = next;
    setRoute(next);
    if (!from || from.page !== next.page || from.view !== next.view) window.scrollTo(0, 0);
  }, []);

  const setParams = useCallback<RouterValue['setParams']>(
    (patch, options = { replace: true }) => {
      const from = routeRef.current;
      if (!from) return;
      const params: RouteParams = { ...from.params };
      for (const [name, value] of Object.entries(patch) as Array<
        [keyof RouteParams, string | undefined]
      >) {
        if (value) params[name] = value;
        else delete params[name];
      }
      const next = normalizeRoute({ ...from, params });
      if (sameRoute(from, next)) return;
      window.history[options.replace ? 'replaceState' : 'pushState']({}, '', routeHref(next));
      routeRef.current = next;
      setRoute(next);
    },
    [],
  );

  const value = useMemo(() => ({ route, navigate, setParams }), [route, navigate, setParams]);
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useRouter(): RouterValue {
  const value = useContext(RouterContext);
  if (!value) throw new Error('useRouter must be used inside RouterProvider');
  return value;
}

/** For screens that only render once a route exists. */
export function useRoute(): RouterValue & { route: Route } {
  const value = useRouter();
  if (!value.route) throw new Error('This screen was rendered before a route was chosen');
  return value as RouterValue & { route: Route };
}

export interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: RouteInput;
}

/** A real link: it can be opened in a new tab, copied and bookmarked. A plain click stays in the app. */
export function Link({ to, onClick, children, ...rest }: LinkProps) {
  const { route, navigate } = useRouter();
  const target = route ? withStickyScope(route, to) : to;

  function handleClick(e: MouseEvent<HTMLAnchorElement>) {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return;
    }
    e.preventDefault();
    navigate(to);
  }

  return (
    <a {...rest} href={routeHref(target)} onClick={handleClick}>
      {children}
    </a>
  );
}

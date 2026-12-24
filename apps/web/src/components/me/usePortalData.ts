import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  IssuedKey,
  PaginatedUsersResponse,
  PublicTeamOption,
  SetupManifestResponse,
  TokenUsageAnalyticsResponse,
} from '@agy/shared';
import {
  ApiError,
  getAuthTeams,
  getIssuedKeys,
  getPaginatedUsers,
  getPortalMe,
  getSetupManifest,
  getUsageAnalytics,
  type PortalMeResponse,
} from '../../api/client';
import { useSession } from '../../session';

export type PersonOption = PaginatedUsersResponse['items'][number];

const NOT_ENROLLED = new Set(['NOT_FOUND', 'USER_NOT_FOUND', 'USER_NOT_ENROLLED']);

const isMissingProfile = (err: unknown) =>
  err instanceof ApiError && (err.status === 404 || NOT_ENROLLED.has(err.code ?? ''));

/** Service accounts have no page of their own. */
const isServiceAccount = (userId?: string | null) => Boolean(userId?.startsWith('sa:'));

/**
 * Everything My usage shows. Admins can look at the page of someone else; when an admin has no profile, the page
 * opens with the person who spent the most.
 */
export function usePortalData() {
  const { whoAmI } = useSession();
  const me = whoAmI.user;
  const isAdmin = Boolean(whoAmI.authenticated && (me?.role === 'org_admin' || me?.role === 'bu_admin'));
  const isUnitAdmin = me?.role === 'bu_admin';
  /** Signed in through the company's proxy, but without an account in the console yet. */
  const needsEnrollment = Boolean(whoAmI.authenticated && whoAmI.authSource === 'iap' && !me && whoAmI.email);

  const [portalMe, setPortalMe] = useState<PortalMeResponse | null>(null);
  const [manifest, setManifest] = useState<SetupManifestResponse | null>(null);
  const [people, setPeople] = useState<PersonOption[]>([]);
  const [keys, setKeys] = useState<IssuedKey[]>([]);
  const [teams, setTeams] = useState<PublicTeamOption[]>([]);
  const [usage, setUsage] = useState<TokenUsageAnalyticsResponse | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [usageTry, setUsageTry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const shownUserId = useRef<string | null>(null);

  const show = useCallback((next: PortalMeResponse | null) => {
    setPortalMe(next);
    setKeys(next?.keys ?? []);
    shownUserId.current = next?.user.userId ?? null;
  }, []);

  const load = useCallback(
    async (silent = false, userId?: string) => {
      if (!silent) setLoading(true);
      setError(null);
      const loadPeople = async () => {
        const page = await getPaginatedUsers({ userStatus: 'active', page: 1, pageSize: 20, sortBy: 'spend_desc' }).catch(() => null);
        const items = (page?.items ?? []).filter((p) => !isUnitAdmin || p.role !== 'org_admin');
        setPeople(items);
        return items;
      };
      const showSomeone = async (items: PersonOption[]) => {
        const chosen = (!isServiceAccount(userId) && items.find((p) => p.userId === userId)) || items[0];
        show(chosen ? await getPortalMe(chosen.userId) : null);
      };
      try {
        void getSetupManifest()
          .then(setManifest)
          .catch(() => null);
        if (needsEnrollment) {
          setTeams(await getAuthTeams().catch(() => []));
          show(null);
          return;
        }
        const target = userId || me?.userId;
        const peopleSoon = isAdmin ? loadPeople() : null;
        if (peopleSoon && (isServiceAccount(me?.userId) || isServiceAccount(target))) {
          await showSomeone(await peopleSoon);
          return;
        }
        try {
          show(await getPortalMe(isServiceAccount(target) ? undefined : target));
        } catch (err) {
          if (!peopleSoon || !isMissingProfile(err)) throw err;
          await showSomeone(await peopleSoon);
        }
      } catch (err) {
        if (isMissingProfile(err)) show(null);
        else setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [isAdmin, isUnitAdmin, needsEnrollment, me?.userId, show],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const selectPerson = useCallback(
    async (userId: string) => {
      if (userId && userId !== shownUserId.current) show(await getPortalMe(userId));
    },
    [show],
  );

  const activeUserId = portalMe?.user.userId ?? '';
  useEffect(() => {
    setUsage(null);
    setUsageError(null);
    if (!activeUserId) return;
    const controller = new AbortController();
    getUsageAnalytics({ scopeType: 'user', scopeId: activeUserId, range: 'mtd' }, { signal: controller.signal })
      .then((res) => !controller.signal.aborted && setUsage(res))
      .catch((err) => !controller.signal.aborted && setUsageError(err instanceof Error ? err.message : String(err)));
    return () => controller.abort();
  }, [activeUserId, usageTry]);

  const refreshKeys = useCallback(async () => {
    if (!activeUserId || isServiceAccount(activeUserId)) return;
    const next = await getIssuedKeys(activeUserId).catch(() => null);
    if (next) setKeys(next);
  }, [activeUserId]);

  return {
    isAdmin,
    isUnitAdmin,
    needsEnrollment,
    portalMe,
    manifest,
    people,
    keys,
    teams,
    usage,
    usageError,
    retryUsage: () => setUsageTry((n) => n + 1),
    loading,
    error,
    load,
    selectPerson,
    refreshKeys,
  };
}

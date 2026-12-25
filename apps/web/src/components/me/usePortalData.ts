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
import type { PortalPeriod } from './portalPeriod';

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
export function usePortalData(period: PortalPeriod) {
  const { whoAmI } = useSession();
  const me = whoAmI.user;
  const isAdmin = Boolean(whoAmI.authenticated && (me?.role === 'org_admin' || me?.role === 'bu_admin'));
  const isUnitAdmin = me?.role === 'bu_admin';
  /** Signed in through the company's proxy, but without an account in the console yet. */
  const needsEnrollment = Boolean(whoAmI.authenticated && whoAmI.authSource === 'iap' && !me && whoAmI.email);
  const { portalRange, usageRange, usageMonth } = period;

  const [portalMe, setPortalMe] = useState<PortalMeResponse | null>(null);
  const [manifest, setManifest] = useState<SetupManifestResponse | null>(null);
  const [people, setPeople] = useState<PersonOption[]>([]);
  const [keys, setKeys] = useState<IssuedKey[]>([]);
  const [teams, setTeams] = useState<PublicTeamOption[]>([]);
  const [usage, setUsage] = useState<TokenUsageAnalyticsResponse | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [usageTry, setUsageTry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shownUserId = useRef<string | null>(null);
  const loadSeq = useRef(0);

  const show = useCallback((next: PortalMeResponse | null) => {
    setPortalMe(next);
    setKeys(next?.keys ?? []);
    shownUserId.current = next?.user.userId ?? null;
  }, []);

  const load = useCallback(
    async (silent = false, userId?: string) => {
      const seq = ++loadSeq.current;
      const keepVisible = silent || Boolean(shownUserId.current);
      if (keepVisible) setRefreshing(true);
      else setLoading(true);
      setError(null);
      const loadPeople = async () => {
        const page = await getPaginatedUsers({ userStatus: 'active', page: 1, pageSize: 20, sortBy: 'spend_desc' }).catch(() => null);
        const items = (page?.items ?? []).filter((p) => !isUnitAdmin || p.role !== 'org_admin');
        if (seq === loadSeq.current) setPeople(items);
        return items;
      };
      const showSomeone = async (items: PersonOption[]) => {
        const preferred = userId ?? shownUserId.current ?? undefined;
        const chosen = (!isServiceAccount(preferred) && items.find((p) => p.userId === preferred)) || items[0];
        const next = chosen ? await getPortalMe({ userId: chosen.userId, range: portalRange }) : null;
        if (seq === loadSeq.current) show(next);
      };
      try {
        void getSetupManifest()
          .then((m) => {
            if (seq === loadSeq.current) setManifest(m);
          })
          .catch(() => null);
        if (needsEnrollment) {
          const nextTeams = await getAuthTeams().catch(() => []);
          if (seq === loadSeq.current) {
            setTeams(nextTeams);
            show(null);
          }
          return;
        }
        const preserved = isAdmin ? shownUserId.current : null;
        const target = userId || preserved || me?.userId;
        const peopleSoon = isAdmin ? loadPeople() : null;
        if (peopleSoon && (isServiceAccount(target) || (!userId && !shownUserId.current && isServiceAccount(me?.userId)))) {
          await showSomeone(await peopleSoon);
          return;
        }
        try {
          const next = await getPortalMe({
            userId: isServiceAccount(target) ? undefined : target,
            range: portalRange,
          });
          if (seq === loadSeq.current) show(next);
        } catch (err) {
          if (!peopleSoon || !isMissingProfile(err)) throw err;
          await showSomeone(await peopleSoon);
        }
      } catch (err) {
        if (seq !== loadSeq.current) return;
        if (isMissingProfile(err)) show(null);
        else setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === loadSeq.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [isAdmin, isUnitAdmin, needsEnrollment, me?.userId, portalRange, show],
  );

  useEffect(() => {
    void load(Boolean(shownUserId.current), shownUserId.current ?? undefined);
  }, [load]);

  const selectPerson = useCallback(
    async (userId: string) => {
      if (!userId || userId === shownUserId.current) return;
      const seq = ++loadSeq.current;
      setRefreshing(true);
      try {
        const next = await getPortalMe({ userId, range: portalRange });
        if (seq === loadSeq.current) show(next);
      } finally {
        if (seq === loadSeq.current) setRefreshing(false);
      }
    },
    [portalRange, show],
  );

  const activeUserId = portalMe?.user.userId ?? '';
  useEffect(() => {
    setUsage(null);
    setUsageError(null);
    if (!activeUserId) return;
    const controller = new AbortController();
    getUsageAnalytics(
      { scopeType: 'user', scopeId: activeUserId, range: usageRange, month: usageMonth },
      { signal: controller.signal },
    )
      .then((res) => !controller.signal.aborted && setUsage(res))
      .catch((err) => !controller.signal.aborted && setUsageError(err instanceof Error ? err.message : String(err)));
    return () => controller.abort();
  }, [activeUserId, usageRange, usageMonth, usageTry]);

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
    refreshing,
    error,
    load,
    selectPerson,
    refreshKeys,
  };
}

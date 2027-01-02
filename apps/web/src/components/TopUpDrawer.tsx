import { useContext, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Building2, ShieldCheck, User, Users, type LucideIcon } from 'lucide-react';
import type {
  HierarchyTreeResponse,
  PaginatedUsersResponse,
  ScopeType,
  TopUpRequest,
  TopUpScopeType,
  TopUpTargetPeriod,
  UserRole,
} from '@agy/shared';
import { ApiError, getPaginatedUsers, getPortalMe } from '../api/client';
import { applyInstantTopUp, createTopUpRequest } from '../api/topups';
import { PORTAL_COPY, fill, formatNextMonthlyResetDate, type PortalLocale } from '../i18n/portalCopy';
import { SessionContext } from '../session';
import { cn } from '../utils/cn';
import { formatDisplayCurrency, formatUsdSubtitle, pluralize } from '../utils/format';
import { AsyncScopePicker, type ScopeSelection } from './AsyncScopePicker';
import { myTopUpScopes } from './me/topUpTargets';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';
import { BudgetPreview } from './topup/BudgetPreview';
import { requestScope, type TopUpBudget, type TopUpDrawerTarget, type TopUpScopeOption } from './topup/types';
import { whyNoTopUp } from './topup/whyNot';
import { Callout } from './ui/Callout';
import { SearchableSelect } from './ui/SearchableSelect';
import { formatMoney } from './viz';

export type { TopUpDrawerTarget, TopUpScopeOption } from './topup/types';

const FIRST_AMOUNT: Record<ScopeType, string> = { user: '25', team: '500', bu: '1000', org: '2500' };
const USER_DAILY_PRESETS = ['10', '25', '50', '100'];
const POOL_MONTHLY_PRESETS = ['250', '500', '1000', '2500'];
const USER_DAILY_DAYS = ['1', '3', '7', '14'];
const POOL_MONTHLY_DAYS = ['1', '3', '7', '14', '30'];
export const TOPUP_DURATION_END_OF_MONTH = 'end_of_month';
export const TOPUP_DURATION_CUSTOM_DATE = 'custom_date';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/** Shared pools default to the end of the active budget month; personal daily boosts default to 1 day (today). */
export function defaultDurationForScope(scope: ScopeType | undefined): string {
  return scope && scope !== 'user' ? TOPUP_DURATION_END_OF_MONTH : '1';
}

function formatDateKeyInTz(date: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

const SCOPES: Array<{ id: TopUpScopeType; icon: LucideIcon; word: 'scopeUser' | 'scopeTeam' | 'scopeBu' }> = [
  { id: 'user', icon: User, word: 'scopeUser' },
  { id: 'team', icon: Users, word: 'scopeTeam' },
  { id: 'bu', icon: Building2, word: 'scopeBu' },
];

interface TopUpDrawerProps {
  target: TopUpDrawerTarget | null;
  userRole?: UserRole | null;
  currentUserId?: string | null;
  currentBuId?: string | null;
  currentTeamId?: string | null;
  currentEmail?: string | null;
  tree?: HierarchyTreeResponse | null;
  /** The console is in English. My usage passes the language chosen there. */
  locale?: PortalLocale;
  onClose: () => void;
  onCompleted: () => void;
}

function resolveBudgetFromTree(
  tree: HierarchyTreeResponse | null | undefined,
  scopeType: ScopeType,
  scopeId: string,
): TopUpBudget | null {
  if (!tree || !scopeId || scopeType === 'user') return null;
  for (const org of tree.organizations) {
    if (scopeType === 'org' && org.orgId === scopeId) {
      return {
        monthlySpendUsd: org.monthlySpendUsd,
        effectiveLimitUsd: org.effectiveLimitUsd,
        monthlyUncapped: Boolean(org.policy?.monthlyUncapped),
        activeTopupUsd: org.activeTopupUsd,
        status: org.status,
        targetPeriod: 'monthly',
      };
    }
    for (const bu of org.businessUnits) {
      if (scopeType === 'bu' && bu.buId === scopeId) {
        return {
          monthlySpendUsd: bu.monthlySpendUsd,
          effectiveLimitUsd: bu.effectiveLimitUsd,
          monthlyUncapped: Boolean(bu.policy?.monthlyUncapped),
          activeTopupUsd: bu.activeTopupUsd,
          status: bu.status,
          targetPeriod: 'monthly',
        };
      }
      if (scopeType === 'team') {
        for (const tm of bu.teams) {
          if (tm.teamId === scopeId) {
            return {
              monthlySpendUsd: tm.monthlySpendUsd,
              effectiveLimitUsd: tm.effectiveLimitUsd,
              monthlyUncapped: Boolean(tm.policy?.monthlyUncapped),
              activeTopupUsd: tm.activeTopupUsd,
              status: tm.status,
              targetPeriod: 'monthly',
            };
          }
        }
      }
    }
  }
  return null;
}

function userNodeToBudget(u: PaginatedUsersResponse['items'][number]): TopUpBudget {
  return {
    dailySpendUsd: u.dailySpendUsd,
    dailyLimitUsd: u.dailyLimitUsd ?? u.policy?.dailyUsdLimit ?? null,
    monthlySpendUsd: u.monthlySpendUsd,
    effectiveLimitUsd: u.effectiveLimitUsd,
    monthlyUncapped: Boolean(u.monthlyUncapped ?? u.policy?.monthlyUncapped),
    activeTopupUsd: u.activeTopupUsd,
    status: u.effectiveStatus ?? u.status,
    targetPeriod: 'daily',
  };
}

/** Gives extra budget right away, or requests an approval. Unified across Inbox, Budgets, and My usage. */
export function TopUpDrawer({
  target,
  userRole = null,
  currentUserId = null,
  currentBuId = null,
  currentTeamId = null,
  currentEmail = null,
  tree = null,
  locale = 'en',
  onClose,
  onCompleted,
}: TopUpDrawerProps) {
  const { pushToast } = useToast();
  const session = useContext(SessionContext);
  const copy = PORTAL_COPY[locale];
  const t = copy.topUp;
  const isTh = locale === 'th';
  const money = (usd: number) => (isTh ? formatMoney(usd).replace(/^under /, 'ไม่ถึง ') : formatMoney(usd));
  const daysText = (n: number, isDaily: boolean) => {
    if (n === 1) {
      return isDaily ? (isTh ? '1 วัน (วันนี้)' : '1 day (Today)') : t.dayOne;
    }
    return fill(t.dayMany, { n });
  };

  const initialScope: ScopeType =
    target?.allowScopePicker && target.mode === 'emergency' && userRole === 'team_manager'
      ? 'user'
      : (target?.scopeType ?? 'user');

  const [scopeType, setScopeType] = useState<TopUpScopeType>(() => requestScope(initialScope));
  const [selectedTeamId, setSelectedTeamId] = useState<string>(() =>
    initialScope === 'team' ? (target?.scopeId ?? '') : '',
  );
  const [fetched, setFetched] = useState<TopUpScopeOption[]>([]);
  const [hydratedUserBudget, setHydratedUserBudget] = useState<TopUpBudget | null>(null);
  const [pickerSelection, setPickerSelection] = useState<ScopeSelection | null>(null);
  const [buEmergencyTab, setBuEmergencyTab] = useState<'team' | 'user'>('team');
  const [buEmergencyQuery, setBuEmergencyQuery] = useState('');
  const [buEmergencyUsers, setBuEmergencyUsers] = useState<PaginatedUsersResponse['items']>([]);
  const [buEmergencyLoadingUsers, setBuEmergencyLoadingUsers] = useState(false);

  const [amount, setAmount] = useState(() => FIRST_AMOUNT[initialScope]);
  const [amountTouched, setAmountTouched] = useState(false);
  const [days, setDays] = useState(() => defaultDurationForScope(initialScope));
  const [customExpiresDate, setCustomExpiresDate] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isBuAdmin = userRole === 'bu_admin';
  const isTeamManager = userRole === 'team_manager';
  const usePicker = Boolean(target?.allowScopePicker);
  const useBuEmergencyPicker = usePicker && target?.mode === 'emergency' && isBuAdmin;

  // Reset form whenever the drawer opens on a new target.
  useEffect(() => {
    if (!target) return;
    const isTmEmergencyPicker =
      Boolean(target.allowScopePicker) && target.mode === 'emergency' && isTeamManager;
    const firstScope: ScopeType = isTmEmergencyPicker ? 'user' : target.scopeType;
    setScopeType(requestScope(firstScope));
    setSelectedTeamId(firstScope === 'team' ? target.scopeId : '');
    setAmount(FIRST_AMOUNT[firstScope]);
    setAmountTouched(false);
    setDays(defaultDurationForScope(firstScope));
    setCustomExpiresDate('');
    setReason('');
    setError(null);
    setFetched([]);
    setHydratedUserBudget(null);
    setBuEmergencyTab(firstScope === 'user' ? 'user' : 'team');
    setBuEmergencyQuery('');
    if (target.allowScopePicker) {
      if (isTmEmergencyPicker && target.scopeType !== 'user') {
        setPickerSelection({ scopeType: 'user', scopeId: '', label: 'Select person…' });
      } else {
        setPickerSelection({
          scopeType: target.scopeType,
          scopeId: target.scopeId,
          label: target.scopeName || 'Select target…',
        });
      }
    } else {
      setPickerSelection(null);
    }
  }, [target, isTeamManager]);

  // Hydrate personal scopes & live daily allowance stats when opening from My usage or without daily metrics.
  useEffect(() => {
    if (!target || target.allowScopePicker) return;
    let active = true;

    const existingUserScope = target.availableScopes?.find((o) => o.scopeType === 'user');
    const missingSelfDaily =
      target.mode === 'request' &&
      ((target.scopeType === 'user' && (target.dailySpendUsd === undefined || target.dailyLimitUsd === undefined)) ||
        (existingUserScope &&
          (existingUserScope.dailySpendUsd === undefined || existingUserScope.dailyLimitUsd === undefined)) ||
        !target.availableScopes?.length);

    if (missingSelfDaily) {
      getPortalMe(target.requesterUserId)
        .then((me) => {
          if (!active) return;
          const baseScopes = myTopUpScopes(me, {
            preferredTeamId: target.scopeType === 'team' ? target.scopeId : undefined,
          }).map((s) =>
            s.scopeType === 'user'
              ? {
                  ...s,
                  dailySpendUsd: me.user.dailySpendUsd,
                  dailyLimitUsd: me.user.dailyLimitUsd ?? me.user.policy?.dailyUsdLimit ?? null,
                  targetPeriod: 'daily' as TopUpTargetPeriod,
                }
              : { ...s, targetPeriod: 'monthly' as TopUpTargetPeriod },
          );
          setFetched(baseScopes);
          setHydratedUserBudget({
            dailySpendUsd: me.user.dailySpendUsd,
            dailyLimitUsd: me.user.dailyLimitUsd ?? me.user.policy?.dailyUsdLimit ?? null,
            monthlySpendUsd: me.user.monthlySpendUsd,
            effectiveLimitUsd: me.user.effectiveLimitUsd,
            monthlyUncapped: Boolean(me.user.monthlyUncapped ?? me.user.policy?.monthlyUncapped),
            activeTopupUsd: me.user.activeTopupUsd ?? 0,
            status: me.user.effectiveStatus ?? me.user.status,
            targetPeriod: 'daily',
          });
        })
        .catch(() => null);
      return () => {
        active = false;
      };
    }

    if (
      target.mode === 'emergency' &&
      target.scopeType === 'user' &&
      target.scopeId &&
      (target.dailySpendUsd === undefined || target.dailyLimitUsd === undefined)
    ) {
      getPaginatedUsers({ q: target.scopeName, page: 1, pageSize: 15 })
        .then((res) => {
          if (!active) return;
          const match = res.items.find((u) => u.userId === target.scopeId);
          if (match) setHydratedUserBudget(userNodeToBudget(match));
        })
        .catch(() => null);
    }

    return () => {
      active = false;
    };
  }, [target]);

  // BU-scoped teams list for BU admin emergency picker (Segregation of Duties).
  const buEmergencyTeams = useMemo(() => {
    if (!useBuEmergencyPicker) return [];
    const out: Array<{ teamId: string; name: string; buName: string; userCount: number }> = [];
    for (const org of tree?.organizations ?? []) {
      for (const bu of org.businessUnits) {
        if (currentBuId && bu.buId !== currentBuId) continue;
        for (const tm of bu.teams) {
          out.push({ teamId: tm.teamId, name: tm.name, buName: bu.name, userCount: tm.userCount });
        }
      }
    }
    const q = buEmergencyQuery.trim().toLowerCase();
    return q
      ? out.filter(
          (tm) =>
            tm.name.toLowerCase().includes(q) ||
            tm.buName.toLowerCase().includes(q) ||
            tm.teamId.toLowerCase().includes(q),
        )
      : out;
  }, [useBuEmergencyPicker, tree, currentBuId, buEmergencyQuery]);

  // Async server-backed directory search for BU admin emergency user grants (excludes self & org_admin).
  useEffect(() => {
    if (!useBuEmergencyPicker || buEmergencyTab !== 'user') return;
    let active = true;
    setBuEmergencyLoadingUsers(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers({
        q: buEmergencyQuery.trim() || undefined,
        buId: currentBuId || undefined,
        userStatus: 'active',
        sortBy: 'spend_desc',
        page: 1,
        pageSize: 20,
      })
        .then((res) => {
          if (!active) return;
          setBuEmergencyUsers(
            res.items.filter(
              (u) =>
                u.userId !== currentUserId &&
                (!currentEmail || u.email.trim().toLowerCase() !== currentEmail.trim().toLowerCase()) &&
                u.role !== 'org_admin',
            ),
          );
        })
        .catch(() => {
          if (active) setBuEmergencyUsers([]);
        })
        .finally(() => {
          if (active) setBuEmergencyLoadingUsers(false);
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [useBuEmergencyPicker, buEmergencyTab, buEmergencyQuery, currentBuId, currentUserId, currentEmail]);

  // Build scope options when opened from `/me` (not using full scope picker), keeping secondary project teams.
  const allOptions = useMemo<TopUpScopeOption[]>(() => {
    if (!target || target.mode !== 'request' || target.allowScopePicker) return [];
    const base = target.availableScopes?.length ? target.availableScopes : fetched;
    const enriched = base.map((o) => {
      if (o.scopeType !== 'user') return o;
      const fromFetched = fetched.find((f) => f.scopeType === 'user');
      return {
        ...o,
        dailySpendUsd: o.dailySpendUsd ?? fromFetched?.dailySpendUsd ?? hydratedUserBudget?.dailySpendUsd,
        dailyLimitUsd:
          o.dailyLimitUsd !== undefined
            ? o.dailyLimitUsd
            : fromFetched?.dailyLimitUsd !== undefined
              ? fromFetched.dailyLimitUsd
              : hydratedUserBudget?.dailyLimitUsd,
        targetPeriod: 'daily' as TopUpTargetPeriod,
      };
    });
    const own = requestScope(target.scopeType);
    const hasOwn = enriched.some(
      (o) => o.scopeType === own && (own !== 'team' || !target.scopeId || o.scopeId === target.scopeId),
    );
    const all = hasOwn
      ? enriched
      : [
          ...enriched,
          {
            ...target,
            ...(own === 'user' && hydratedUserBudget ? hydratedUserBudget : {}),
            scopeType: own,
          },
        ];
    const seen = new Set<string>();
    const deduped: TopUpScopeOption[] = [];
    for (const o of all) {
      const key = `${o.scopeType}:${o.scopeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(o);
    }
    return deduped;
  }, [target, fetched, hydratedUserBudget]);

  const teamOptions = useMemo(
    () => allOptions.filter((o) => o.scopeType === 'team'),
    [allOptions],
  );
  const activeTeamOption =
    teamOptions.find((o) => o.scopeId === selectedTeamId) ?? teamOptions[0] ?? null;

  const options = useMemo<TopUpScopeOption[]>(
    () =>
      SCOPES.flatMap(({ id }) => {
        if (id === 'team') return activeTeamOption ? [activeTeamOption] : [];
        const match = allOptions.find((o) => o.scopeType === id);
        return match ? [match] : [];
      }),
    [allOptions, activeTeamOption],
  );

  const isRequest = target?.mode === 'request';
  const chosenOption =
    isRequest && !usePicker ? (options.find((o) => o.scopeType === scopeType) ?? options[0] ?? null) : null;

  const activeScopeType: ScopeType = usePicker
    ? (pickerSelection?.scopeType ?? target?.scopeType ?? 'team')
    : chosenOption
      ? chosenOption.scopeType
      : (target?.scopeType ?? 'user');
  const activeScopeId = usePicker
    ? (pickerSelection?.scopeId ?? '')
    : chosenOption
      ? chosenOption.scopeId
      : (target?.scopeId ?? '');
  const activeScopeName = usePicker
    ? (pickerSelection?.label ?? '')
    : chosenOption
      ? chosenOption.scopeName
      : (target?.scopeName ?? '');
  const activeTargetUserRole = usePicker ? pickerSelection?.user?.role : target?.targetUserRole;

  const effectiveTargetPeriod: TopUpTargetPeriod =
    activeScopeType === 'user' ? 'daily' : 'monthly';
  const isDaily = effectiveTargetPeriod === 'daily';

  const previewBudget = useMemo<TopUpBudget | null>(() => {
    if (!target) return null;
    if (usePicker) {
      if (!activeScopeId) return null;
      if (activeScopeType === 'user') {
        if (pickerSelection?.user) return userNodeToBudget(pickerSelection.user);
        if (hydratedUserBudget) return hydratedUserBudget;
        return { targetPeriod: 'daily' };
      }
      return resolveBudgetFromTree(tree, activeScopeType, activeScopeId) ?? { targetPeriod: 'monthly' };
    }
    const base: TopUpBudget = chosenOption ? { ...target, ...chosenOption } : { ...target };
    if (activeScopeType === 'user' && hydratedUserBudget) {
      return {
        ...base,
        dailySpendUsd: base.dailySpendUsd ?? hydratedUserBudget.dailySpendUsd,
        dailyLimitUsd: base.dailyLimitUsd !== undefined ? base.dailyLimitUsd : hydratedUserBudget.dailyLimitUsd,
        activeTopupUsd: base.activeTopupUsd ?? hydratedUserBudget.activeTopupUsd,
        status: base.status ?? hydratedUserBudget.status,
        targetPeriod: 'daily',
      };
    }
    return { ...base, targetPeriod: effectiveTargetPeriod };
  }, [target, usePicker, activeScopeId, activeScopeType, pickerSelection, hydratedUserBudget, tree, chosenOption, effectiveTargetPeriod]);

  // Hydrate daily user stats if picker starts on a prefilled user without full UserNode.
  useEffect(() => {
    if (!usePicker || activeScopeType !== 'user' || !activeScopeId || pickerSelection?.user) return;
    let active = true;
    if (currentUserId && activeScopeId === currentUserId) {
      getPortalMe(currentUserId)
        .then((me) => {
          if (!active) return;
          setHydratedUserBudget({
            dailySpendUsd: me.user.dailySpendUsd,
            dailyLimitUsd: me.user.dailyLimitUsd ?? me.user.policy?.dailyUsdLimit ?? null,
            monthlySpendUsd: me.user.monthlySpendUsd,
            effectiveLimitUsd: me.user.effectiveLimitUsd,
            monthlyUncapped: Boolean(me.user.monthlyUncapped ?? me.user.policy?.monthlyUncapped),
            activeTopupUsd: me.user.activeTopupUsd ?? 0,
            status: me.user.effectiveStatus ?? me.user.status,
            targetPeriod: 'daily',
          });
        })
        .catch(() => null);
    }
    return () => {
      active = false;
    };
  }, [usePicker, activeScopeType, activeScopeId, pickerSelection?.user, currentUserId]);

  const effectiveTargetForRules: TopUpDrawerTarget | null = target
    ? {
        ...target,
        scopeType: activeScopeType,
        scopeId: activeScopeId,
        scopeName: activeScopeName,
        targetUserRole: activeTargetUserRole,
      }
    : null;

  const why = whyNoTopUp(
    effectiveTargetForRules,
    { role: userRole, userId: currentUserId, buId: currentBuId },
    t,
  );

  // Org admins opening a personal request for themselves can apply immediately so they never trap themselves in an approval queue.
  const isOrgAdminSelfRequest =
    userRole === 'org_admin' &&
    isRequest &&
    activeScopeType === 'user' &&
    Boolean(activeScopeId) &&
    (!currentUserId || activeScopeId === currentUserId || target?.requesterUserId === activeScopeId);

  const presets = isDaily ? USER_DAILY_PRESETS : POOL_MONTHLY_PRESETS;
  const dayOptions = isDaily ? USER_DAILY_DAYS : POOL_MONTHLY_DAYS;
  const isEndOfMonth = !isDaily && days === TOPUP_DURATION_END_OF_MONTH;
  const isCustomDate = !isDaily && days === TOPUP_DURATION_CUSTOM_DATE;
  const parsed = Number(amount);
  const extraUsd = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  const parsedDays = isEndOfMonth || isCustomDate ? 0 : Math.round(Number(days));
  const showMultiDayTotal = isDaily && extraUsd > 0 && parsedDays > 1;
  const totalDailyUsd = showMultiDayTotal ? Number((extraUsd * parsedDays).toFixed(4)) : 0;
  const hasPersonalMonthlyCap = previewBudget?.monthlyUncapped === false;
  const orgTimeZone = session?.capabilities?.orgTimeZone ?? 'UTC';
  const billingCycleStartDay = session?.capabilities?.billingCycleStartDay ?? 1;
  const nextResetLabel = session?.capabilities
    ? formatNextMonthlyResetDate(orgTimeZone, locale, billingCycleStartDay).dateLabel
    : null;
  const minCustomDate = formatDateKeyInTz(new Date(), orgTimeZone);
  const maxCustomDate = formatDateKeyInTz(new Date(Date.now() + 365 * DAY_MS), orgTimeZone);

  function updateForScope(nextScope: ScopeType, prevScope: ScopeType) {
    const crossedPeriod = (prevScope === 'user') !== (nextScope === 'user');
    if (!amountTouched || crossedPeriod) {
      setAmount(FIRST_AMOUNT[nextScope]);
      if (crossedPeriod) setAmountTouched(false);
    }
    if (crossedPeriod) {
      setDays(defaultDurationForScope(nextScope));
      setCustomExpiresDate('');
    } else if (nextScope === 'user' && !USER_DAILY_DAYS.includes(days)) {
      setDays('1');
    }
  }

  function pickScope(next: TopUpScopeType) {
    const prev = scopeType;
    setScopeType(next);
    updateForScope(next, prev);
  }

  function handlePickerChange(next: ScopeSelection) {
    const prev = activeScopeType;
    setPickerSelection(next);
    setHydratedUserBudget(next.user ? userNodeToBudget(next.user) : null);
    updateForScope(next.scopeType, prev);
  }

  function pickAmount(next: string) {
    setAmount(next);
    setAmountTouched(true);
  }

  async function executeSubmit(action: 'request' | 'instant') {
    if (!target) return;
    if (!activeScopeId) {
      setError('Select a target person, team, or business unit first.');
      return;
    }
    if (why) {
      setError(why);
      return;
    }
    if (extraUsd <= 0) {
      setError(t.errAmount);
      return;
    }
    if (isCustomDate) {
      const trimmedDate = customExpiresDate.trim();
      if (!ISO_DATE_RE.test(trimmedDate)) {
        setError(isTh ? 'เลือกวันที่สิ้นสุด' : 'Choose an end date.');
        return;
      }
      if (trimmedDate < minCustomDate) {
        setError(isTh ? 'วันที่สิ้นสุดต้องเป็นวันนี้หรือหลังจากนี้' : 'End date must be today or later.');
        return;
      }
    } else if (!isEndOfMonth && (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 31)) {
      setError(t.errDays);
      return;
    }
    const trimmedReason = reason.trim();
    if (action === 'request' && trimmedReason.length < 5) {
      setError('Enter a brief reason (at least 5 characters).');
      return;
    }

    setError(null);
    setSaving(true);
    const amountLabel = isDaily ? `${money(extraUsd)}/day` : money(extraUsd);
    const trimmedDate = customExpiresDate.trim();
    const durationFields = isEndOfMonth
      ? {}
      : isCustomDate
        ? { expiresAt: trimmedDate }
        : { durationDays: parsedDays };
    const said = {
      amount: amountLabel,
      days: isEndOfMonth
        ? isTh
          ? 'จนสิ้นสุดรอบงบประมาณเดือนนี้'
          : 'the end of the budget month'
        : isCustomDate
          ? trimmedDate
          : daysText(parsedDays, isDaily),
      name: activeScopeName || target.scopeName,
    };

    try {
      if (action === 'instant') {
        await applyInstantTopUp({
          scopeType: activeScopeType,
          scopeId: activeScopeId,
          amountUsd: extraUsd,
          ...durationFields,
          targetPeriod: effectiveTargetPeriod,
          reason: trimmedReason || (isOrgAdminSelfRequest ? 'Org admin daily allowance boost' : t.gaveReason),
        });
        const gaveDescription = isEndOfMonth
          ? isTh
            ? 'มีผลทันทีจนสิ้นสุดรอบงบประมาณเดือนนี้ และปลดล็อกข้อจำกัดวงเงินแล้ว'
            : 'Active immediately until the end of the budget month. Any limit block has been cleared.'
          : isCustomDate
            ? isTh
              ? `มีผลทันทีถึง ${trimmedDate} และปลดล็อกข้อจำกัดวงเงินแล้ว`
              : `Active immediately until ${trimmedDate}. Any limit block has been cleared.`
            : fill(t.gaveDetail, said);
        pushToast({
          variant: 'success',
          title: fill(t.gaveTitle, said),
          description: gaveDescription,
        });
      } else {
        const reqScopeType: TopUpScopeType = requestScope(activeScopeType);
        const created = (await createTopUpRequest({
          requesterUserId: target.requesterUserId,
          scopeType: reqScopeType,
          scopeId: activeScopeId,
          requestedUsd: extraUsd,
          ...durationFields,
          targetPeriod: effectiveTargetPeriod,
          justification: trimmedReason,
        })) as TopUpRequest & { joined?: boolean; requesterCount?: number; message?: string };
        if (created?.joined) {
          const count =
            typeof created.requesterCount === 'number' && Number.isFinite(created.requesterCount)
              ? created.requesterCount
              : 1;
          pushToast({
            variant: 'success',
            title: t.joinedTitle,
            description: count === 1 ? t.joinedDetailOne : fill(t.joinedDetail, { n: count }),
          });
        } else {
          const sentDescription = isEndOfMonth
            ? isTh
              ? `ส่งคำขอ ${amountLabel} จนสิ้นสุดรอบงบประมาณเดือนนี้แล้ว อยู่ระหว่างรอผู้อนุมัติพิจารณา`
              : `Requested ${amountLabel} until the end of the budget month. Pending approver review.`
            : isCustomDate
              ? isTh
                ? `ส่งคำขอ ${amountLabel} ถึง ${trimmedDate} แล้ว อยู่ระหว่างรอผู้อนุมัติพิจารณา`
                : `Requested ${amountLabel} until ${trimmedDate}. Pending approver review.`
              : fill(t.sentDetail, said);
          pushToast({
            variant: 'success',
            title: t.sentTitle,
            description: sentDescription,
          });
        }
      }
      onCompleted();
      onClose();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'APPROVAL_LIMIT_EXCEEDED') {
        const msg = err.message.trim();
        setError(
          !isTh && msg && !msg.includes('APPROVAL_LIMIT_EXCEEDED') && /admin/i.test(msg)
            ? msg
            : t.errApprovalLimit,
        );
      } else {
        setError(err instanceof Error ? err.message : t.errSave);
      }
    } finally {
      setSaving(false);
    }
  }

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    const defaultAction: 'request' | 'instant' =
      !isRequest || isOrgAdminSelfRequest ? 'instant' : 'request';
    void executeSubmit(defaultAction);
  }

  const drawerTitle = usePicker
    ? isRequest
      ? 'Request budget top-up'
      : 'Grant budget top-up'
    : isRequest
      ? isDaily
        ? isTh
          ? 'ขอเพิ่มวงเงินรายวัน'
          : 'Boost daily allowance'
        : t.requestTitle
      : fill(t.emergencyTitle, { name: activeScopeName || target?.scopeName || '' });

  const drawerSubtitle = usePicker
    ? isRequest
      ? 'Boosts a person’s daily allowance or a shared monthly pool once approved.'
      : 'Applies immediately and lifts any active spending cap block.'
    : isRequest
      ? isOrgAdminSelfRequest
        ? 'Apply immediately as an org admin, or submit to Inbox for review.'
        : t.requestSubtitle
      : t.emergencySubtitle;

  const amountLabelText = isDaily
    ? isTh
      ? 'เพิ่มวงเงินรายวัน (USD/วัน)'
      : 'Daily allowance boost (USD/day)'
    : isTh
      ? 'เพิ่มงบประมาณรายเดือน (USD)'
      : 'Monthly pool boost (USD)';

  const primaryAmountDisplay = isDaily ? `${money(extraUsd)}/day` : money(extraUsd);

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={drawerTitle}
      subtitle={drawerSubtitle}
      testId="topup-drawer"
      footer={
        <>
          <button
            type="button"
            id="topup-drawer-cancel"
            onClick={onClose}
            className="ledger-btn-secondary"
            disabled={saving}
          >
            {copy.common.cancel}
          </button>
          {userRole !== 'finops_viewer' && userRole !== 'security_auditor' ? (
            isOrgAdminSelfRequest ? (
              <>
                <button
                  type="button"
                  data-testid="topup-drawer-submit-request"
                  disabled={saving || Boolean(why)}
                  onClick={() => void executeSubmit('request')}
                  className="ledger-btn-secondary"
                >
                  Submit as request
                </button>
                <button
                  type="submit"
                  form="topup-drawer-form"
                  id="topup-drawer-submit"
                  data-testid="topup-drawer-submit"
                  className="ledger-btn-primary"
                  aria-busy={saving || undefined}
                  disabled={saving || Boolean(why)}
                >
                  {saving ? null : <ShieldCheck className="size-3.5" aria-hidden="true" />}
                  {saving ? t.saving : 'Apply immediately (Org admin)'}
                </button>
              </>
            ) : (
              <button
                type="submit"
                form="topup-drawer-form"
                id="topup-drawer-submit"
                data-testid="topup-drawer-submit"
                className="ledger-btn-primary"
                aria-busy={saving || undefined}
                disabled={saving || Boolean(why)}
              >
                {saving
                  ? t.saving
                  : fill(isRequest ? t.askButton : t.giveButton, { amount: primaryAmountDisplay })}
              </button>
            )
          ) : null}
        </>
      }
    >
      {target ? (
        <form id="topup-drawer-form" onSubmit={handleFormSubmit} className="space-y-5">
          {why ? (
            <p
              role="alert"
              data-testid="topup-drawer-sod-block"
              className="rounded-xl border border-status-alert-border bg-warn-soft px-3.5 py-2.5 text-small text-warn"
            >
              {why}
            </p>
          ) : null}
          {error ? (
            <p
              role="alert"
              data-testid="topup-drawer-error"
              className="rounded-xl border border-status-blocked-border bg-bad-soft px-3.5 py-2.5 text-small text-bad"
            >
              {error}
            </p>
          ) : null}

          {isOrgAdminSelfRequest ? (
            <Callout tone="info" testId="topup-org-admin-self-callout">
              <p className="text-small text-mid">
                As an org admin, applying immediately lifts your daily allowance right away and logs an audit entry.
              </p>
            </Callout>
          ) : null}

          {usePicker ? (
            <section data-testid="topup-unified-scope-picker">
              <span className="ledger-label">Target person, team, or business unit</span>
              {useBuEmergencyPicker ? (
                <div
                  data-testid="bu-admin-emergency-target-picker"
                  className="space-y-2.5 rounded-xl border border-line bg-paper p-3"
                >
                  <div className="grid grid-cols-2 gap-1 rounded-lg bg-well p-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setBuEmergencyTab('team');
                        setBuEmergencyQuery('');
                      }}
                      className={cn(
                        'rounded-md py-1.5 text-small font-medium transition-colors',
                        buEmergencyTab === 'team' ? 'bg-card text-ink' : 'text-mid hover:text-ink',
                      )}
                    >
                      Team in your unit
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setBuEmergencyTab('user');
                        setBuEmergencyQuery('');
                      }}
                      className={cn(
                        'rounded-md py-1.5 text-small font-medium transition-colors',
                        buEmergencyTab === 'user' ? 'bg-card text-ink' : 'text-mid hover:text-ink',
                      )}
                    >
                      Person in your unit
                    </button>
                  </div>
                  <input
                    type="text"
                    aria-label="Filter budget top-up targets"
                    value={buEmergencyQuery}
                    onChange={(e) => setBuEmergencyQuery(e.target.value)}
                    placeholder={buEmergencyTab === 'user' ? 'Search people in your unit…' : 'Filter teams…'}
                    className="ledger-input"
                  />
                  <div className="max-h-48 overflow-y-auto rounded-lg border border-line bg-card p-1">
                    {buEmergencyTab === 'team' ? (
                      buEmergencyTeams.length === 0 ? (
                        <p className="px-2.5 py-4 text-center text-small text-muted">No teams found in your unit.</p>
                      ) : (
                        <ul className="space-y-0.5">
                          {buEmergencyTeams.map((tm) => (
                            <li key={tm.teamId}>
                              <button
                                type="button"
                                onClick={() =>
                                  handlePickerChange({ scopeType: 'team', scopeId: tm.teamId, label: tm.name })
                                }
                                className={cn(
                                  'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-small',
                                  activeScopeType === 'team' && activeScopeId === tm.teamId
                                    ? 'bg-accent-subtle font-medium text-ink'
                                    : 'hover:bg-well',
                                )}
                              >
                                <span className="truncate">{tm.name}</span>
                                <span className="shrink-0 font-mono-tabular text-caption text-muted">
                                  {pluralize(tm.userCount, 'person', 'people')}
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      )
                    ) : buEmergencyLoadingUsers ? (
                      <p className="px-2.5 py-4 text-center text-small text-muted">Searching…</p>
                    ) : buEmergencyUsers.length === 0 ? (
                      <p className="px-2.5 py-4 text-center text-small text-muted">No eligible people found.</p>
                    ) : (
                      <ul className="space-y-0.5">
                        {buEmergencyUsers.map((u) => (
                          <li key={u.userId}>
                            <button
                              type="button"
                              onClick={() =>
                                handlePickerChange({
                                  scopeType: 'user',
                                  scopeId: u.userId,
                                  label: u.displayName,
                                  user: u,
                                })
                              }
                              className={cn(
                                'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-small',
                                activeScopeType === 'user' && activeScopeId === u.userId
                                  ? 'bg-accent-subtle font-medium text-ink'
                                  : 'hover:bg-well',
                              )}
                            >
                              <div className="min-w-0">
                                <p className="truncate font-medium text-ink">{u.displayName}</p>
                                <p className="truncate text-caption text-muted">
                                  {u.email} · {u.teamName}
                                </p>
                              </div>
                              <span className="shrink-0 font-mono-tabular text-caption text-mid">
                                {formatDisplayCurrency(u.dailySpendUsd)} today
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : (
                <AsyncScopePicker
                  tree={tree}
                  value={
                    pickerSelection ?? {
                      scopeType: activeScopeType,
                      scopeId: activeScopeId,
                      label: activeScopeName || 'Select target…',
                    }
                  }
                  allowedScopeTypes={
                    !isRequest
                      ? isTeamManager
                        ? (['user'] as ScopeType[])
                        : (['user', 'team', 'bu', 'org'] as ScopeType[])
                      : isTeamManager
                        ? (['user', 'team'] as ScopeType[])
                        : (['user', 'team', 'bu'] as ScopeType[])
                  }
                  userTeamId={isTeamManager ? currentTeamId : null}
                  onChange={handlePickerChange}
                />
              )}
            </section>
          ) : options.length > 0 ? (
            <section data-testid="topup-scope-selector">
              <span className="ledger-label">{t.whichBudget}</span>
              <div role="radiogroup" aria-label={t.whichBudget} className="grid grid-cols-3 gap-2">
                {SCOPES.map(({ id, icon: Icon, word }) => {
                  const option = options.find((o) => o.scopeType === id);
                  if (!option) return null;
                  const on = chosenOption?.scopeType === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      id={`topup-scope-${id}`}
                      data-testid={`topup-scope-${id}`}
                      role="radio"
                      aria-checked={on}
                      onClick={() => pickScope(id)}
                      className={cn(
                        'min-w-0 rounded-xl border px-3 py-2.5 text-left transition-colors',
                        on
                          ? 'border-plot bg-accent-subtle shadow-[inset_0_0_0_1px_var(--plot)]'
                          : 'border-line bg-card hover:border-line-strong hover:bg-row-hover',
                      )}
                    >
                      <span className="flex items-center gap-1.5 text-small font-semibold text-ink">
                        <Icon className={cn('size-4 shrink-0', on ? 'text-plot' : 'text-muted')} strokeWidth={1.75} aria-hidden="true" />
                        <span className="min-w-0">{t[word]}</span>
                      </span>
                      <span title={option.scopeName} className="mt-0.5 block truncate text-caption text-mid">
                        {option.scopeName}
                      </span>
                    </button>
                  );
                })}
              </div>
              {scopeType === 'team' && teamOptions.length > 1 ? (
                <div className="mt-2.5">
                  <label htmlFor="topup-team-select" className="ledger-label">
                    {t.whichTeam}
                  </label>
                  <SearchableSelect
                    id="topup-team-select"
                    testId="topup-team-select"
                    ariaLabel={t.whichTeam}
                    value={activeTeamOption?.scopeId ?? ''}
                    onChange={setSelectedTeamId}
                    searchPlaceholder={isTh ? 'ค้นหาทีม...' : 'Search teams...'}
                    options={teamOptions.map((tm) => ({
                      value: tm.scopeId,
                      label: tm.scopeName,
                      searchText: tm.scopeId,
                    }))}
                  />
                </div>
              ) : null}
            </section>
          ) : null}

          {previewBudget && activeScopeId ? (
            <BudgetPreview
              name={activeScopeName || target.scopeName}
              scopeType={activeScopeType}
              targetPeriod={effectiveTargetPeriod}
              budget={previewBudget}
              extraUsd={extraUsd}
              copy={copy}
              locale={locale}
              money={money}
            />
          ) : null}

          <div>
            <label htmlFor="topup-amount-usd" className="ledger-label">
              {amountLabelText}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="topup-amount-usd"
                data-testid="topup-amount-input"
                type="number"
                step="1"
                min="1"
                required
                value={amount}
                onChange={(e) => pickAmount(e.target.value)}
                className="ledger-input w-28 flex-1 font-mono-tabular"
              />
              {presets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={amount === preset}
                  title={formatUsdSubtitle(Number(preset), 0) ?? undefined}
                  onClick={() => pickAmount(preset)}
                  className={cn(
                    'min-h-10 rounded-lg border px-2.5 font-mono-tabular text-small font-medium transition-colors sm:min-h-9',
                    amount === preset
                      ? 'border-plot bg-accent-subtle text-plot'
                      : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  +{formatDisplayCurrency(Number(preset), { decimals: 0 })}
                  {isDaily ? '/d' : ''}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label htmlFor="topup-duration-days" className="ledger-label">
              {isDaily ? t.expiresAfter : isTh ? 'ระยะเวลา' : 'Duration'}
            </label>
            <select
              id="topup-duration-days"
              data-testid="topup-duration-select"
              value={days}
              onChange={(e) => setDays(e.target.value)}
              className="ledger-input"
            >
              {!isDaily ? (
                <option value={TOPUP_DURATION_END_OF_MONTH}>
                  {isTh ? 'สิ้นสุดรอบงบประมาณเดือนนี้' : 'End of budget month'}
                </option>
              ) : null}
              {dayOptions.map((d) => (
                <option key={d} value={d}>
                  {daysText(Number(d), isDaily)}
                </option>
              ))}
              {!isDaily ? (
                <option value={TOPUP_DURATION_CUSTOM_DATE}>
                  {isTh ? 'เลือกวันที่สิ้นสุด' : 'Custom date'}
                </option>
              ) : null}
            </select>
            {isCustomDate ? (
              <div className="mt-2">
                <label htmlFor="topup-custom-expires-at" className="ledger-label">
                  {isTh ? 'วันที่สิ้นสุด' : 'End date'}
                </label>
                <input
                  id="topup-custom-expires-at"
                  data-testid="topup-custom-date-input"
                  type="date"
                  required
                  min={minCustomDate}
                  max={maxCustomDate}
                  value={customExpiresDate}
                  onChange={(e) => setCustomExpiresDate(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            ) : null}
            <p className="ledger-hint" data-testid={isDaily ? 'topup-midnight-hint' : undefined}>
              {isEndOfMonth
                ? isTh
                  ? nextResetLabel
                    ? `หมดอายุอัตโนมัติเมื่อสิ้นสุดรอบงบประมาณเดือนนี้ (${nextResetLabel})`
                    : 'หมดอายุอัตโนมัติเมื่อสิ้นสุดรอบงบประมาณเดือนนี้'
                  : nextResetLabel
                    ? `Ends automatically at the end of the budget month (${nextResetLabel}).`
                    : 'Ends automatically at the end of the budget month.'
                : isCustomDate
                  ? customExpiresDate
                    ? isTh
                      ? `สิ้นสุดเมื่อจบวันที่ ${customExpiresDate}`
                      : `Ends at the end of ${customExpiresDate}.`
                    : isTh
                      ? 'เลือกวันสุดท้ายที่ต้องการให้วงเงินเสริมมีผล'
                      : 'Pick the last day this top-up should apply.'
                  : isDaily
                    ? parsedDays > 1
                      ? `${fill(t.endsNote, { days: daysText(parsedDays, isDaily) })} ${fill(t.midnightHint, { tz: orgTimeZone })}`
                      : fill(t.midnightHint, { tz: orgTimeZone })
                    : `${fill(t.endsNote, { days: daysText(parsedDays, isDaily) })}${
                        !isTh ? ' After it ends, the cap returns to the monthly limit.' : ''
                      }`}
            </p>
            {showMultiDayTotal ? (
              <div
                data-testid="topup-total-summary"
                className="mt-2.5 rounded-lg border border-line bg-paper px-3 py-2 text-small"
              >
                <p className="font-mono-tabular font-semibold text-ink">
                  {isTh
                    ? `รวม: ${money(totalDailyUsd)} (${money(extraUsd)} x ${parsedDays} วัน)`
                    : `Total: ${money(totalDailyUsd)} (${money(extraUsd)} x ${parsedDays} days)`}
                </p>
                {isRequest ? (
                  <p className="mt-0.5 text-caption text-mid">
                    {isTh
                      ? hasPersonalMonthlyCap
                        ? `การอนุมัติอัตโนมัติจะตรวจสอบจากยอด ${money(extraUsd)} ที่เพิ่มเข้าเพดานรายเดือน`
                        : `การอนุมัติอัตโนมัติจะตรวจสอบจากยอดรวมทั้ง ${parsedDays} วัน`
                      : hasPersonalMonthlyCap
                        ? `Auto-approve checks the ${money(extraUsd)} added to your monthly cap.`
                        : `Auto-approve checks the total amount across all ${parsedDays} days.`}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>

          <div>
            <label htmlFor="topup-reason" className="ledger-label">
              {isOrgAdminSelfRequest ? `${t.reason} (optional for immediate boost)` : t.reason}
            </label>
            <textarea
              id="topup-reason"
              data-testid="topup-reason-input"
              rows={3}
              required={!isOrgAdminSelfRequest}
              minLength={isOrgAdminSelfRequest ? undefined : 5}
              placeholder={isRequest ? t.reasonRequestHint : t.reasonEmergencyHint}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="ledger-input resize-none"
            />
          </div>
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}

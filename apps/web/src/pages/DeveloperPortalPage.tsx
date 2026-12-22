import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DisplayCurrency,
  IssuedKey,
  PaginatedUsersResponse,
  PrimaryDistributionChannel,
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
  selfEnrollDeveloper,
  type PortalMeResponse,
} from '../api/client';
import { EnrolledDevicesPanel } from '../components/EnrolledDevicesPanel';
import { AdminPreviewPicker } from '../components/me/AdminPreviewPicker';
import { ConnectLaptopSection } from '../components/me/ConnectLaptopSection';
import { MyQuotaSummary } from '../components/me/MyQuotaSummary';
import { MyRecentActivity } from '../components/me/MyRecentActivity';
import { MySpendCharts } from '../components/me/MySpendCharts';
import { useToast } from '../components/ToastProvider';
import {
  TopUpDrawer,
  type TopUpDrawerTarget,
  type TopUpScopeOption,
} from '../components/TopUpDrawer';
import { EmptyNote, LoadError, PageHeader, Skeleton } from '../components/ui/Page';
import {
  PortalLocaleToggle,
  formatNextMonthlyResetDate,
  usePortalLocale,
} from '../i18n/portalCopy';
import { useRoute } from '../router';
import { useSession } from '../session';
import { formatDisplayCurrency, formatRoleLabel } from '../utils/format';

export function DeveloperPortalPage() {
  const { route, setParams } = useRoute();
  const { capabilities, whoAmI, role, userId: sessionUserId, buId: sessionBuId, refresh } =
    useSession();
  const { pushToast } = useToast();
  const { locale, setLocale, copy } = usePortalLocale();
  const tp = copy.portal;

  const isAdminPrincipal = Boolean(
    whoAmI.authenticated && (whoAmI.user?.role === 'org_admin' || whoAmI.user?.role === 'bu_admin'),
  );
  const isBuAdmin = whoAmI.user?.role === 'bu_admin';
  const showIapEnrollBanner = Boolean(
    whoAmI.authenticated && whoAmI.authSource === 'iap' && !whoAmI.user && whoAmI.email,
  );
  const isDemoSeed = capabilities.seedMode === 'demo';

  const [portalMe, setPortalMe] = useState<PortalMeResponse | null>(null);
  const [setupManifest, setSetupManifest] = useState<SetupManifestResponse | null>(null);
  const [adminPreviewUsers, setAdminPreviewUsers] = useState<PaginatedUsersResponse['items']>([]);
  const [selectedUserId, setSelectedUserId] = useState<string>(() =>
    whoAmI.user?.userId && !whoAmI.user.userId.startsWith('sa:') ? whoAmI.user.userId : '',
  );
  const [userKeys, setUserKeys] = useState<IssuedKey[]>([]);
  const [myUsage, setMyUsage] = useState<TokenUsageAnalyticsResponse | null>(null);
  const [publicTeams, setPublicTeams] = useState<PublicTeamOption[]>([]);
  const [enrollTeamId, setEnrollTeamId] = useState(whoAmI.defaultTeamId ?? '');
  const [enrolling, setEnrolling] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);

  const loadedUserIdRef = useRef<string | null>(null);

  const loadPortalData = useCallback(
    async (silent = false, forceSelectUserId?: string) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const manifestPromise = getSetupManifest().catch(() => null);

        if (showIapEnrollBanner) {
          const [manifest, teamsList] = await Promise.all([
            manifestPromise,
            getAuthTeams().catch(() => []),
          ]);
          if (manifest) setSetupManifest(manifest);
          setPublicTeams(teamsList);
          if (teamsList.length > 0) {
            setEnrollTeamId((prev) => prev || whoAmI.defaultTeamId || teamsList[0].teamId);
          }
          setPortalMe(null);
          setAdminPreviewUsers([]);
          return;
        }

        const isSyntheticSaPrincipal = Boolean(whoAmI.user?.userId?.startsWith('sa:'));
        const requestedTargetId = forceSelectUserId || whoAmI.user?.userId || undefined;
        const isSyntheticTarget = Boolean(requestedTargetId?.startsWith('sa:'));

        const loadAdminFallback = async (preferredId?: string) => {
          const [manifest, usersPage] = await Promise.all([
            manifestPromise,
            getPaginatedUsers({
              userStatus: 'active',
              page: 1,
              pageSize: 20,
              sortBy: 'spend_desc',
            }).catch(() => null),
          ]);
          if (manifest) setSetupManifest(manifest);
          const rawItems = usersPage?.items ?? [];
          const candidates = isBuAdmin
            ? rawItems.filter((item) => item.role !== 'org_admin')
            : rawItems;
          setAdminPreviewUsers(candidates);
          if (candidates.length === 0) {
            setPortalMe(null);
            setUserKeys([]);
            setSelectedUserId('');
            loadedUserIdRef.current = null;
            return;
          }
          const chosen =
            (preferredId && !preferredId.startsWith('sa:')
              ? candidates.find((c) => c.userId === preferredId)
              : undefined) ?? candidates[0];
          const previewMe = await getPortalMe(chosen.userId);
          setPortalMe(previewMe);
          setUserKeys(previewMe.keys ?? []);
          setSelectedUserId(previewMe.user.userId);
          loadedUserIdRef.current = previewMe.user.userId;
        };

        if (isAdminPrincipal && (isSyntheticSaPrincipal || isSyntheticTarget)) {
          await loadAdminFallback(forceSelectUserId);
          return;
        }

        try {
          const [manifest, me, previewPage] = await Promise.all([
            manifestPromise,
            getPortalMe(isSyntheticTarget ? undefined : requestedTargetId),
            isAdminPrincipal
              ? getPaginatedUsers({
                  userStatus: 'active',
                  page: 1,
                  pageSize: 20,
                  sortBy: 'spend_desc',
                }).catch(() => null)
              : Promise.resolve(null),
          ]);
          if (manifest) setSetupManifest(manifest);
          const candidates = (previewPage?.items ?? []).filter(
            (item) => !isBuAdmin || item.role !== 'org_admin',
          );
          setAdminPreviewUsers(candidates);
          setPortalMe(me);
          setUserKeys(me.keys ?? []);
          setSelectedUserId(me.user.userId);
          loadedUserIdRef.current = me.user.userId;
        } catch (meErr) {
          const isMissing =
            meErr instanceof ApiError &&
            (meErr.status === 404 ||
              meErr.code === 'NOT_FOUND' ||
              meErr.code === 'USER_NOT_FOUND' ||
              meErr.code === 'USER_NOT_ENROLLED');
          if (isAdminPrincipal && isMissing) {
            await loadAdminFallback(forceSelectUserId);
          } else {
            throw meErr;
          }
        }
      } catch (err) {
        if (
          err instanceof ApiError &&
          (err.code === 'USER_NOT_ENROLLED' ||
            err.code === 'USER_NOT_FOUND' ||
            err.code === 'NOT_FOUND' ||
            err.status === 404)
        ) {
          setPortalMe(null);
        } else {
          setError(err instanceof Error ? err.message : 'Unable to load usage data.');
        }
      } finally {
        setLoading(false);
      }
    },
    [isAdminPrincipal, isBuAdmin, showIapEnrollBanner, whoAmI.defaultTeamId, whoAmI.user?.userId],
  );

  // Initial load once per mount / identity change
  useEffect(() => {
    void loadPortalData(false);
  }, [loadPortalData]);

  // Admin switching previewed engineer
  const handleSelectPreviewUser = useCallback(async (userId: string) => {
    if (!userId || userId === loadedUserIdRef.current) return;
    setSelectedUserId(userId);
    try {
      const me = await getPortalMe(userId);
      setPortalMe(me);
      setUserKeys(me.keys ?? []);
      loadedUserIdRef.current = me.user.userId;
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not switch view',
        description: err instanceof Error ? err.message : 'Unable to load user profile',
      });
    }
  }, [pushToast]);

  const activeUserId = portalMe?.user.userId ?? '';

  // Single usage analytics request per active person (for token mix & org timezone)
  useEffect(() => {
    if (!activeUserId) {
      setMyUsage(null);
      return;
    }
    const controller = new AbortController();
    void getUsageAnalytics(
      { scopeType: 'user', scopeId: activeUserId, range: 'mtd' },
      { signal: controller.signal },
    )
      .then((res) => {
        if (!controller.signal.aborted) setMyUsage(res);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMyUsage(null);
      });
    return () => controller.abort();
  }, [activeUserId]);

  const handleRefreshKeys = useCallback(async () => {
    if (!activeUserId || activeUserId.startsWith('sa:')) return;
    try {
      const keys = await getIssuedKeys(activeUserId);
      setUserKeys(keys);
    } catch {
      // Non-fatal
    }
  }, [activeUserId]);

  const portalDisplayCurrency: DisplayCurrency =
    portalMe?.displayCurrency ?? capabilities.displayCurrency ?? 'USD';
  const portalExchangeRate: number =
    typeof portalMe?.exchangeRateToUsd === 'number' &&
    Number.isFinite(portalMe.exchangeRateToUsd) &&
    portalMe.exchangeRateToUsd > 0
      ? portalMe.exchangeRateToUsd
      : typeof capabilities.exchangeRateToUsd === 'number' &&
          Number.isFinite(capabilities.exchangeRateToUsd) &&
          capabilities.exchangeRateToUsd > 0
        ? capabilities.exchangeRateToUsd
        : 1;
  const isPortalUsd = portalDisplayCurrency === 'USD';
  const fmtPortalMoney = useCallback(
    (usd: number | null | undefined, decimals?: number) =>
      formatDisplayCurrency(usd, {
        currency: portalDisplayCurrency,
        rate: portalExchangeRate,
        decimals,
      }),
    [portalDisplayCurrency, portalExchangeRate],
  );

  const availableTopUpScopes = useMemo<TopUpScopeOption[]>(() => {
    if (!portalMe) return [];
    const userMonthlyUncapped = Boolean(
      portalMe.user.monthlyUncapped ?? portalMe.user.policy?.monthlyUncapped,
    );
    return [
      {
        scopeType: 'user',
        scopeId: portalMe.user.userId,
        scopeName: portalMe.user.displayName || portalMe.user.email,
        monthlySpendUsd: portalMe.user.monthlySpendUsd,
        effectiveLimitUsd: portalMe.user.effectiveLimitUsd,
        monthlyUncapped: userMonthlyUncapped,
        activeTopupUsd: portalMe.user.activeTopupUsd ?? 0,
        status: portalMe.user.effectiveStatus ?? portalMe.user.status,
      },
      {
        scopeType: 'team',
        scopeId: portalMe.team.teamId,
        scopeName: portalMe.team.name,
        monthlySpendUsd: portalMe.team.monthlySpendUsd,
        effectiveLimitUsd: portalMe.team.effectiveLimitUsd,
        monthlyUncapped: Boolean(portalMe.team.monthlyUncapped),
        status: portalMe.team.status,
      },
      {
        scopeType: 'bu',
        scopeId: portalMe.bu.buId,
        scopeName: portalMe.bu.name,
        monthlySpendUsd: portalMe.bu.monthlySpendUsd,
        effectiveLimitUsd: portalMe.bu.effectiveLimitUsd,
        monthlyUncapped: Boolean(portalMe.bu.monthlyUncapped),
        status: portalMe.bu.status,
      },
    ];
  }, [portalMe]);

  const defaultTopUpTarget = useMemo<TopUpDrawerTarget | null>(() => {
    if (!portalMe) return null;
    const lim = portalMe.user.limitingScope;
    if (
      lim === 'team_monthly' ||
      ((portalMe.team.status === 'blocked' || portalMe.team.status === 'downgraded') &&
        portalMe.user.status === 'healthy')
    ) {
      return {
        mode: 'request',
        scopeType: 'team',
        scopeId: portalMe.team.teamId,
        scopeName: portalMe.team.name,
        requesterUserId: portalMe.user.userId,
        availableScopes: availableTopUpScopes,
      };
    }
    if (
      lim === 'bu_monthly' ||
      lim === 'org_monthly' ||
      ((portalMe.bu.status === 'blocked' || portalMe.bu.status === 'downgraded') &&
        portalMe.user.status === 'healthy' &&
        portalMe.team.status === 'healthy')
    ) {
      return {
        mode: 'request',
        scopeType: 'bu',
        scopeId: portalMe.bu.buId,
        scopeName: portalMe.bu.name,
        requesterUserId: portalMe.user.userId,
        availableScopes: availableTopUpScopes,
      };
    }
    return {
      mode: 'request',
      scopeType: 'user',
      scopeId: portalMe.user.userId,
      scopeName: portalMe.user.displayName,
      requesterUserId: portalMe.user.userId,
      availableScopes: availableTopUpScopes,
    };
  }, [portalMe, availableTopUpScopes]);

  // Deep-link support from CLI, VS Code extension, and 429 error links:
  // `/me?action=topup&scope=...` (translated from `/?mode=portal&action=topup&scope=...` by routes.ts)
  // and legacy `#topup` hash. Opens TopUpDrawer pre-filled with scope and clears action/scope from URL.
  useEffect(() => {
    if (!portalMe) return;
    const routeAction = route.params.action?.toLowerCase();
    const rawHash = (window.location.hash || '').replace(/^#\/?/, '').trim();
    const [hashPath, hashQuery] = rawHash.split('?');
    const hasHashTopup = hashPath.toLowerCase() === 'topup';
    if (routeAction !== 'topup' && !hasHashTopup) return;

    const hashScope = new URLSearchParams(hashQuery ?? '').get('scope') ?? '';
    const rawScope = (route.params.scope || hashScope).trim().toLowerCase();

    if (rawScope === 'team' || rawScope === 'team_monthly') {
      setTopUpTarget({
        mode: 'request',
        scopeType: 'team',
        scopeId: portalMe.team.teamId,
        scopeName: portalMe.team.name,
        requesterUserId: portalMe.user.userId,
        availableScopes: availableTopUpScopes,
      });
    } else if (
      rawScope === 'bu' ||
      rawScope === 'bu_monthly' ||
      rawScope === 'org' ||
      rawScope === 'org_monthly'
    ) {
      setTopUpTarget({
        mode: 'request',
        scopeType: 'bu',
        scopeId: portalMe.bu.buId,
        scopeName: portalMe.bu.name,
        requesterUserId: portalMe.user.userId,
        availableScopes: availableTopUpScopes,
      });
    } else {
      setTopUpTarget({
        mode: 'request',
        scopeType: 'user',
        scopeId: portalMe.user.userId,
        scopeName: portalMe.user.displayName,
        requesterUserId: portalMe.user.userId,
        availableScopes: availableTopUpScopes,
      });
    }

    if (routeAction === 'topup' || route.params.scope) {
      setParams({ action: undefined, scope: undefined });
    }
    if (hasHashTopup) {
      window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}`);
    }
  }, [portalMe, availableTopUpScopes, route.params.action, route.params.scope, setParams]);

  const deploymentProfile =
    setupManifest?.deploymentProfile ??
    portalMe?.deploymentProfile ??
    capabilities.deploymentProfile ??
    'enterprise';
  const isGovCitizenProfile = deploymentProfile === 'government_citizen';
  const allowPhase1Keys =
    (portalMe?.allowPhase1StaticKeys ?? capabilities.allowPhase1StaticKeys ?? true) &&
    !isGovCitizenProfile;

  async function handleSelfEnroll() {
    setEnrolling(true);
    try {
      const targetTeamId = enrollTeamId || whoAmI.defaultTeamId || publicTeams[0]?.teamId;
      const res = await selfEnrollDeveloper({
        ...(targetTeamId ? { teamId: targetTeamId } : {}),
      });
      await refresh();
      await loadPortalData(true, res.user.userId);
      const quotaParts: string[] = [];
      if (res.policy) {
        if (res.policy.monthlyUncapped) {
          quotaParts.push(copy.common.uncapped);
        } else {
          quotaParts.push(`${fmtPortalMoney(res.policy.monthlyUsdLimit, 0)}/mo`);
        }
        if (res.policy.dailyUsdLimit !== null && res.policy.dailyUsdLimit !== undefined) {
          quotaParts.push(`${fmtPortalMoney(res.policy.dailyUsdLimit, 0)}/day`);
        }
      }
      const quotaDetail = quotaParts.length > 0 ? ` (${quotaParts.join(' · ')})` : '';
      pushToast({
        variant: 'success',
        title: res.created ? tp.toastEnrolledTitle : tp.toastAlreadyEnrolledTitle,
        description: res.created
          ? `${res.user.email}${quotaDetail}. ${allowPhase1Keys ? tp.toastEnrolledKeysSuffix : tp.toastEnrolledConnectSuffix}`
          : res.user.email,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Activation failed',
        description: err instanceof Error ? err.message : 'Unable to activate account',
      });
    } finally {
      setEnrolling(false);
    }
  }

  const modelDisplayNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of portalMe?.effectiveAllowedModels ?? []) {
      map.set(m.modelId, m.displayName);
      map.set(m.modelId.toLowerCase(), m.displayName);
    }
    for (const m of portalMe?.coaching?.topModels ?? []) {
      map.set(m.modelId, m.displayName);
      map.set(m.modelId.toLowerCase(), m.displayName);
    }
    return map;
  }, [portalMe?.effectiveAllowedModels, portalMe?.coaching?.topModels]);

  const iapEnrollBanner = showIapEnrollBanner ? (
    <section
      data-testid="iap-self-enroll-banner"
      className="flex flex-wrap items-center justify-between gap-4 border-y border-line py-4"
    >
      <div className="min-w-0 space-y-1">
        <p className="text-body font-semibold text-ink">
          {tp.iapEnrollTitlePrefix}{' '}
          <span className="font-mono-tabular text-plot">{whoAmI.email}</span>
        </p>
        <p className="text-small text-mid">
          {allowPhase1Keys ? tp.iapEnrollDescWithKeys : tp.iapEnrollDescNoKeys}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2.5">
        {publicTeams.length > 0 ? (
          <select
            id="portal-enroll-team-select"
            data-testid="portal-enroll-team-select"
            aria-label={tp.iapEnrollTeamAria}
            value={enrollTeamId || publicTeams[0].teamId}
            onChange={(e) => setEnrollTeamId(e.target.value)}
            className="ledger-input w-56"
          >
            {publicTeams.map((t) => (
              <option key={t.teamId} value={t.teamId}>
                {t.name} ({t.buName})
              </option>
            ))}
          </select>
        ) : null}
        <button
          type="button"
          id="btn-self-enroll"
          data-testid="btn-self-enroll"
          disabled={enrolling}
          onClick={() => void handleSelfEnroll()}
          className="ledger-btn-primary"
        >
          {enrolling ? tp.btnEnrolling : tp.btnEnrollAccount}
        </button>
      </div>
    </section>
  ) : null;

  if (loading && !portalMe && !showIapEnrollBanner) {
    return (
      <div className="space-y-6" data-testid="developer-portal-page">
        <PageHeader
          title={tp.pageTitle}
          actions={<PortalLocaleToggle locale={locale} onChange={setLocale} />}
        />
        <div className="grid grid-cols-1 gap-6 border-y border-line py-5 sm:grid-cols-2 lg:grid-cols-4">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
        <Skeleton className="h-52 w-full" />
      </div>
    );
  }

  if (error && !portalMe && !showIapEnrollBanner) {
    return (
      <div className="space-y-6" data-testid="developer-portal-page">
        <PageHeader
          title={tp.pageTitle}
          actions={<PortalLocaleToggle locale={locale} onChange={setLocale} />}
        />
        <LoadError
          what={tp.loadErrorWhat}
          detail={error}
          onRetry={() => void loadPortalData(false)}
        />
      </div>
    );
  }

  if (!portalMe) {
    return (
      <div className="space-y-6" data-testid="developer-portal-page">
        <PageHeader
          title={tp.pageTitle}
          actions={<PortalLocaleToggle locale={locale} onChange={setLocale} />}
        />
        {iapEnrollBanner ?? (
          <div data-testid="portal-empty-state">
            <EmptyNote
              title={tp.noProfileTitle}
              body={isAdminPrincipal ? tp.noProfileAdminDesc : tp.noProfileDesc}
            />
          </div>
        )}
      </div>
    );
  }

  const resetInfo = formatNextMonthlyResetDate(
    myUsage?.timezone || portalMe.user.policy?.resetTimezone || 'UTC',
    locale,
    capabilities.billingCycleStartDay,
  );
  const activeTopupUsd = portalMe.user.activeTopupUsd ?? 0;
  const topupExpiresAt =
    portalMe.user.topupExpiresAt ??
    portalMe.user.policy?.tempTopupExpiresAt ??
    portalMe.user.policy?.activeTopupGrants?.[0]?.expiresAt ??
    null;

  const primaryTopUpBtnLabel =
    defaultTopUpTarget?.scopeType === 'team'
      ? tp.askTeamBudgetBtn
      : defaultTopUpTarget?.scopeType === 'bu'
        ? tp.askUnitBudgetBtn
        : tp.askMoreBudgetBtn;

  const gatewayUrl =
    setupManifest?.gatewayUrl ??
    portalMe.gatewayPublicHost ??
    'https://agy-gateway.corp.internal';
  const controlPlaneUrl =
    setupManifest?.controlPlaneUrl ??
    portalMe.controlPlaneHost ??
    (typeof window !== 'undefined' ? window.location.origin : 'https://ai-portal.corp.internal');
  const brokerPublicUrl =
    setupManifest?.brokerUrl ??
    portalMe.brokerPublicUrl ??
    capabilities.brokerPublicUrl ??
    `${controlPlaneUrl.replace(/\/+$/, '')}/api/v1/broker`;
  const setupBaseUrl = (
    portalMe.setupBaseUrl ??
    capabilities.setupBaseUrl ??
    `${controlPlaneUrl.replace(/\/+$/, '')}/api/v1/setup`
  ).replace(/\/+$/, '');
  const hostedCloudIdeUrl = (
    setupManifest?.hostedCloudIdeUrl ??
    portalMe.hostedCloudIdeUrl ??
    capabilities.hostedCloudIdeUrl ??
    ''
  ).trim();
  const extensionMarketplaceUrl = (
    setupManifest?.extensionMarketplaceUrl ??
    portalMe.extensionMarketplaceUrl ??
    capabilities.extensionMarketplaceUrl ??
    ''
  ).trim();

  const channelFlags = {
    ideExtension:
      setupManifest?.channels.ideExtension ??
      portalMe.distIdeExtensionEnabled ??
      capabilities.distIdeExtensionEnabled ??
      true,
    desktopInstaller:
      setupManifest?.channels.desktopInstaller ??
      portalMe.distDesktopInstallerEnabled ??
      capabilities.distDesktopInstallerEnabled ??
      true,
    browserWorkspace:
      (setupManifest?.channels.browserWorkspace ??
        portalMe.distBrowserWorkspaceEnabled ??
        capabilities.distBrowserWorkspaceEnabled ??
        false) && Boolean(hostedCloudIdeUrl),
    pipeToShell:
      setupManifest?.channels.pipeToShell ??
      portalMe.allowPipeToShellInstallers ??
      capabilities.allowPipeToShellInstallers ??
      false,
  };

  const primaryChannel: PrimaryDistributionChannel =
    setupManifest?.primaryDistributionChannel ??
    portalMe.primaryDistributionChannel ??
    capabilities.primaryDistributionChannel ??
    'ide_extension';

  const zeroExposureEnabled =
    portalMe.zeroExposureBrokerEnabled ?? capabilities.zeroExposureBrokerEnabled ?? true;
  const maxDevicesPerUser =
    portalMe.maxDevicesPerUser ?? capabilities.maxDevicesPerUser ?? 2;
  const activeDeviceCount = (portalMe.enrolledDevices ?? []).filter(
    (d) => d.status === 'active',
  ).length;

  const isPreviewingOther =
    isAdminPrincipal && Boolean(whoAmI.user?.userId) && portalMe.user.userId !== whoAmI.user?.userId;

  const headerTitle = isPreviewingOther
    ? portalMe.user.displayName
    : portalMe.user.displayName || tp.pageTitle;

  const headerLede = (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-small text-mid">
      <span className="font-mono-tabular" title={portalMe.user.email}>
        {portalMe.user.email}
      </span>
      <span aria-hidden="true">·</span>
      <span>
        {portalMe.team.name} ({portalMe.bu.name})
      </span>
      <span aria-hidden="true">·</span>
      <span>
        {tp.roles[portalMe.user.role as keyof typeof tp.roles] ?? formatRoleLabel(portalMe.user.role)}
      </span>
    </span>
  );

  return (
    <div className="space-y-8" data-testid="developer-portal-page">
      {/* PageHeader: person's name, admin preview picker (if admin), EN / ไทย toggle, ONE primary button */}
      <PageHeader
        title={headerTitle}
        lede={headerLede}
        actions={
          <>
            {isAdminPrincipal ? (
              <div data-testid="admin-portal-preview-bar" className="flex items-center gap-2">
                <span className="hidden text-small text-muted sm:inline">
                  {tp.adminPreviewLabel}
                </span>
                <AdminPreviewPicker
                  selectedUserId={selectedUserId || portalMe.user.userId}
                  selectedDisplayName={portalMe.user.displayName}
                  selectedEmail={portalMe.user.email}
                  excludeOrgAdmins={isBuAdmin}
                  initialUsers={adminPreviewUsers}
                  copy={copy}
                  onSelect={(picked) => void handleSelectPreviewUser(picked.userId)}
                />
              </div>
            ) : null}
            <PortalLocaleToggle locale={locale} onChange={setLocale} />
            {defaultTopUpTarget ? (
              <button
                type="button"
                id="portal-request-topup-btn"
                data-testid="portal-request-topup-btn"
                onClick={() => setTopUpTarget(defaultTopUpTarget)}
                className="ledger-btn-primary"
              >
                {primaryTopUpBtnLabel}
              </button>
            ) : null}
          </>
        }
      />

      {iapEnrollBanner}

      {/* 1) Budget and limits strip */}
      <div className="rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-ledger)]">
        <MyQuotaSummary
          user={portalMe.user}
          team={portalMe.team}
          bu={portalMe.bu}
          resetDateLabel={resetInfo.dateLabel}
          resetTimeZone={resetInfo.timeZone}
          activeTopupUsd={activeTopupUsd}
          topupExpiresAt={topupExpiresAt}
          locale={locale}
          copy={copy}
          fmtMoney={fmtPortalMoney}
        />
      </div>

      {/* 2) Spend by day + Spend by model + token mix */}
      <div className="rounded-xl border border-line bg-card p-6 shadow-[var(--shadow-ledger)]">
        <MySpendCharts
          coaching={portalMe.coaching}
          usage={myUsage}
          allowedModels={portalMe.effectiveAllowedModels ?? []}
          tpmLimit={myUsage?.scope.tpmLimit ?? portalMe.user.policy?.tpmLimit ?? null}
          rpmLimit={myUsage?.scope.rpmLimit ?? portalMe.user.policy?.rpmLimit ?? null}
          maxParallel={
            myUsage?.scope.maxParallelRequests ?? portalMe.user.policy?.maxParallelRequests ?? null
          }
          isUsd={isPortalUsd}
          locale={locale}
          copy={copy}
          fmtMoney={fmtPortalMoney}
        />
      </div>

      {/* 3) Budget requests & Recent requests */}
      <MyRecentActivity
        recentRequests={portalMe.recentRequests ?? []}
        recentTopups={portalMe.recentTopups ?? []}
        modelDisplayNames={modelDisplayNames}
        isUsd={isPortalUsd}
        locale={locale}
        copy={copy}
        fmtMoney={fmtPortalMoney}
      />

      {/* 4) Connected devices */}
      {zeroExposureEnabled ? (
        <section
          aria-label={tp.connectedDevicesSectionTitle}
          className="border-t border-line pt-6"
        >
          <EnrolledDevicesPanel
            mode="self"
            userId={portalMe.user.userId}
            userRole={portalMe.user.role}
            maxDevicesPerUser={maxDevicesPerUser}
            initialDevices={portalMe.enrolledDevices}
            onDeviceRevoked={() => void loadPortalData(true, selectedUserId || undefined)}
          />
        </section>
      ) : null}

      {/* 5) Connect a laptop (+ collapsed revert + collapsed legacy keys when allowed) */}
      <ConnectLaptopSection
        user={portalMe.user}
        activeDeviceCount={activeDeviceCount}
        setupManifest={setupManifest}
        gatewayUrl={gatewayUrl}
        controlPlaneUrl={controlPlaneUrl}
        brokerPublicUrl={brokerPublicUrl}
        setupBaseUrl={setupBaseUrl}
        hostedCloudIdeUrl={hostedCloudIdeUrl}
        extensionMarketplaceUrl={extensionMarketplaceUrl}
        channelFlags={channelFlags}
        primaryChannel={primaryChannel}
        zeroExposureEnabled={zeroExposureEnabled}
        showLegacyKeys={allowPhase1Keys}
        isDemoSeed={isDemoSeed}
        effectiveModels={portalMe.effectiveAllowedModels ?? []}
        userKeys={userKeys}
        onRefreshKeys={handleRefreshKeys}
        locale={locale}
        copy={copy}
      />

      <TopUpDrawer
        target={topUpTarget}
        userRole={role}
        currentUserId={sessionUserId}
        currentBuId={sessionBuId}
        onClose={() => setTopUpTarget(null)}
        onCompleted={() => void loadPortalData(true, selectedUserId || undefined)}
      />
    </div>
  );
}

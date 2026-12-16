import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  IssueKeyResponse,
  IssuedKey,
  OpsCapabilities,
  PaginatedUsersResponse,
  PortalWhoAmIResponse,
  PrimaryDistributionChannel,
  PublicTeamOption,
  SelfBootstrapResponse,
  SetupManifestArtifact,
  SetupManifestResponse,
  TokenExchangeResponse,
  TokenUsageAnalyticsResponse,
  UserNode,
} from '@agy/shared';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  Laptop,
  PlusCircle,
  Puzzle,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Terminal,
  TrendingUp,
  UserPlus,
  Zap,
} from 'lucide-react';
import {
  ApiError,
  createSelfBootstrap,
  exchangeOidcToken,
  getAuthTeams,
  getIssuedKeys,
  getMdmConfig,
  getPaginatedUsers,
  getPortalMe,
  getPortalWhoAmI,
  getSetupManifest,
  getUsageAnalytics,
  issuePersonalKey,
  revokePersonalKey,
  selfEnrollDeveloper,
  type PortalMeResponse,
  type PortalScopeSummary,
} from '../api/client';
import { BudgetBar } from '../components/BudgetBar';
import { EnrolledDevicesPanel } from '../components/EnrolledDevicesPanel';
import { EmptyState, ErrorBanner, LoadingLedger } from '../components/PageState';
import { BudgetStatusTag, StatusTag, TopUpStatusTag } from '../components/StatusTag';
import { useToast } from '../components/ToastProvider';
import { TopUpDrawer, type TopUpDrawerTarget } from '../components/TopUpDrawer';
import {
  formatCurrency,
  formatDateTime,
  formatIdpProviderLabel,
  formatPercent,
  formatRoleLabel,
  formatTokens,
} from '../utils/format';

type SetupOsTab = 'unix' | 'windows' | 'jetbrains';
type DesktopOsTab = 'macos' | 'windows' | 'linux' | 'jetbrains';
type ShellScriptOsTab = 'unix' | 'windows';

function detectClientOs(): 'macos' | 'windows' | 'linux' {
  if (typeof navigator === 'undefined') return 'macos';
  const navWithUaData = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  const rawPlatform = (
    navWithUaData.userAgentData?.platform ||
    navigator.userAgent ||
    ''
  ).toLowerCase();
  if (rawPlatform.includes('win')) return 'windows';
  if (rawPlatform.includes('mac') || rawPlatform.includes('darwin')) return 'macos';
  return 'linux';
}

function formatArtifactBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

function formatDesktopArtifactLabel(artifact: SetupManifestArtifact): string {
  switch (artifact.id) {
    case 'macos-pkg':
      return 'macOS Universal Installer (.pkg)';
    case 'windows-msi':
      return 'Windows x64 Installer (.msi)';
    case 'windows-arm64-msi':
      return 'Windows ARM64 Installer (.msi)';
    case 'linux-deb':
      return 'Debian / Ubuntu x64 (.deb)';
    case 'linux-arm64-deb':
      return 'Debian / Ubuntu ARM64 (.deb)';
    case 'linux-rpm':
      return 'RHEL / Fedora x64 (.rpm)';
    case 'linux-arm64-rpm':
      return 'RHEL / Fedora ARM64 (.rpm)';
    case 'binary-darwin-arm64':
      return 'macOS Apple Silicon (arm64)';
    case 'binary-darwin-amd64':
      return 'macOS Intel (amd64)';
    case 'binary-windows-amd64':
      return 'Windows x64 (.exe)';
    case 'binary-windows-arm64':
      return 'Windows ARM64 (.exe)';
    case 'binary-linux-amd64':
      return 'Linux x64 (amd64)';
    case 'binary-linux-arm64':
      return 'Linux ARM64 (arm64)';
    default:
      return artifact.filename;
  }
}

function launchCustomProtocolUrl(url: string) {
  if (typeof document === 'undefined') return;
  const link = document.createElement('a');
  link.href = url;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

interface FlattenedUser {
  user: UserNode;
  team: PortalScopeSummary & { teamId: string; managerEmail?: string; expiresAt?: string | null };
  bu: PortalScopeSummary & { buId: string };
  org: PortalScopeSummary & { orgId: string };
}

interface DeveloperPortalPageProps {
  capabilities?: OpsCapabilities | null;
  initialWhoAmI?: PortalWhoAmIResponse | null;
  onEnrolled?: () => Promise<void> | void;
}

export function DeveloperPortalPage({
  capabilities,
  initialWhoAmI,
  onEnrolled,
}: DeveloperPortalPageProps) {
  const { pushToast } = useToast();
  const [demoUsers, setDemoUsers] = useState<PaginatedUsersResponse['items']>([]);
  const [portalMe, setPortalMe] = useState<PortalMeResponse | null>(null);
  const [setupManifest, setSetupManifest] = useState<SetupManifestResponse | null>(null);
  const [whoami, setWhoami] = useState<PortalWhoAmIResponse | null>(initialWhoAmI ?? null);
  const [publicTeams, setPublicTeams] = useState<PublicTeamOption[]>([]);
  const [enrollTeamId, setEnrollTeamId] = useState(initialWhoAmI?.defaultTeamId ?? '');
  const [enrolling, setEnrolling] = useState(false);
  const [downloadingMdm, setDownloadingMdm] = useState(false);
  const [downloadingPhase2Mdm, setDownloadingPhase2Mdm] = useState(false);
  const [userKeys, setUserKeys] = useState<IssuedKey[]>([]);
  const [myUsage, setMyUsage] = useState<TokenUsageAnalyticsResponse | null>(null);
  const [selectedUserId, setSelectedUserId] = useState(initialWhoAmI?.user?.userId ?? '');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Phase 1 Key Issuance
  const [keyAlias, setKeyAlias] = useState('macbook-pro-antigravity');
  const [durationDays, setDurationDays] = useState('30');
  const [issuingKey, setIssuingKey] = useState(false);
  const [issuedResult, setIssuedResult] = useState<IssueKeyResponse | null>(null);
  const [setupOs, setSetupOs] = useState<SetupOsTab>('unix');
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  // Zero-Terminal Citizen & Developer Connect state
  const [activeConnectChannel, setActiveConnectChannel] = useState<PrimaryDistributionChannel>(
    capabilities?.primaryDistributionChannel ?? 'ide_extension',
  );
  const [userSelectedChannel, setUserSelectedChannel] = useState(false);
  const [desktopOs, setDesktopOs] = useState<DesktopOsTab>(() => detectClientOs());
  const [shellOs, setShellOs] = useState<ShellScriptOsTab>(() =>
    detectClientOs() === 'windows' ? 'windows' : 'unix',
  );
  const [bootstrappingTarget, setBootstrappingTarget] = useState<'ide' | 'desktop' | null>(null);
  const [selfBootstrap, setSelfBootstrap] = useState<{
    target: 'ide' | 'desktop';
    data: SelfBootstrapResponse;
  } | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [copiedBootstrapCode, setCopiedBootstrapCode] = useState(false);
  const [copiedDeepLink, setCopiedDeepLink] = useState(false);
  const [copiedShaId, setCopiedShaId] = useState<string | null>(null);
  const [copiedJetBrainsCmd, setCopiedJetBrainsCmd] = useState(false);
  const [copiedShellCmd, setCopiedShellCmd] = useState<'install' | 'uninstall' | null>(null);
  const [revertOpen, setRevertOpen] = useState(false);
  const [copiedRevertKey, setCopiedRevertKey] = useState<string | null>(null);

  // Phase 2 Loopback Token Broker (tucked under Advanced disclosure by default)
  const [phase2Open, setPhase2Open] = useState(false);
  const [exchanging, setExchanging] = useState(false);
  const [brokerResult, setBrokerResult] = useState<TokenExchangeResponse | null>(null);
  const [copiedBroker, setCopiedBroker] = useState(false);
  const [copiedHelperCmd, setCopiedHelperCmd] = useState(false);

  // Request Top-Up Drawer
  const [topUpTarget, setTopUpTarget] = useState<TopUpDrawerTarget | null>(null);

  const isDemoSeed = capabilities?.seedMode === 'demo';

  const loadHierarchy = useCallback(async (silent = false, forceSelectUserId?: string) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [who, teamsList, manifest] = await Promise.all([
        getPortalWhoAmI().catch(() => null),
        getAuthTeams().catch(() => []),
        getSetupManifest().catch(() => null),
      ]);
      if (manifest) {
        setSetupManifest(manifest);
      }
      if (who) {
        setWhoami(who);
        if (who.defaultTeamId) {
          setEnrollTeamId((prev) => prev || who.defaultTeamId || '');
        }
      }
      if (teamsList.length > 0) {
        setPublicTeams(teamsList);
        setEnrollTeamId((prev) => prev || teamsList[0].teamId);
      }

      const isUnenrolledIap = Boolean(who?.authenticated && who.authSource === 'iap' && !who.user);
      if (isUnenrolledIap) {
        setDemoUsers([]);
        setPortalMe(null);
        return;
      }

      const canLoadDemoList = isDemoSeed && who?.user?.role !== 'developer';
      if (canLoadDemoList) {
        const [usersPage, me] = await Promise.all([
          getPaginatedUsers({ page: 1, pageSize: 25, sortBy: 'spend_desc' }).catch(() => null),
          getPortalMe(forceSelectUserId || who?.user?.userId).catch(() => null),
        ]);
        const items = usersPage?.items ?? [];
        setDemoUsers(items);
        setPortalMe(me);
        if (me) setUserKeys(me.keys ?? []);
        setSelectedUserId((prev) => {
          if (forceSelectUserId) return forceSelectUserId;
          if (who?.authenticated && who.user && !prev) return who.user.userId;
          if (prev) return prev;
          return me?.user.userId ?? items[0]?.userId ?? '';
        });
      } else {
        const me = await getPortalMe(forceSelectUserId || who?.user?.userId);
        setDemoUsers([]);
        setPortalMe(me);
        setUserKeys(me.keys ?? []);
        setSelectedUserId(me.user.userId);
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'USER_NOT_ENROLLED') {
        setDemoUsers([]);
        setPortalMe(null);
      } else {
        setError(err instanceof Error ? err.message : 'Failed to load Developer Portal');
      }
    } finally {
      setLoading(false);
    }
  }, [isDemoSeed]);

  useEffect(() => {
    void loadHierarchy(false);
  }, [loadHierarchy]);

  const loadUserKeys = useCallback(async (uid: string) => {
    if (!uid) return;
    try {
      const k = await getIssuedKeys(uid);
      setUserKeys(k);
    } catch {
      setUserKeys([]);
    }
  }, []);

  useEffect(() => {
    if (selectedUserId) {
      setIssuedResult(null);
      setBrokerResult(null);
      void loadUserKeys(selectedUserId);
      if (portalMe && portalMe.user.userId !== selectedUserId) {
        void getPortalMe(selectedUserId)
          .then((me) => setPortalMe(me))
          .catch(() => {});
      }
    }
  }, [selectedUserId, loadUserKeys, portalMe]);

  const availableTeams = useMemo<Array<{ teamId: string; teamName: string; buName: string }>>(
    () => publicTeams.map((t) => ({ teamId: t.teamId, teamName: t.name, buName: t.buName })),
    [publicTeams],
  );

  const currentCtx = useMemo<FlattenedUser | null>(() => {
    if (!portalMe) return null;
    return {
      user: portalMe.user,
      team: portalMe.team,
      bu: portalMe.bu,
      org: portalMe.org,
    };
  }, [portalMe]);

  const resolvedHostedCloudIdeUrl = (
    setupManifest?.hostedCloudIdeUrl ??
    portalMe?.hostedCloudIdeUrl ??
    capabilities?.hostedCloudIdeUrl ??
    ''
  ).trim();

  const resolvedChannelFlags = useMemo(
    () => ({
      ideExtension:
        setupManifest?.channels.ideExtension ??
        portalMe?.distIdeExtensionEnabled ??
        capabilities?.distIdeExtensionEnabled ??
        true,
      desktopInstaller:
        setupManifest?.channels.desktopInstaller ??
        portalMe?.distDesktopInstallerEnabled ??
        capabilities?.distDesktopInstallerEnabled ??
        true,
      browserWorkspace:
        (setupManifest?.channels.browserWorkspace ??
          portalMe?.distBrowserWorkspaceEnabled ??
          capabilities?.distBrowserWorkspaceEnabled ??
          false) && Boolean(resolvedHostedCloudIdeUrl),
      pipeToShell:
        setupManifest?.channels.pipeToShell ??
        portalMe?.allowPipeToShellInstallers ??
        capabilities?.allowPipeToShellInstallers ??
        false,
    }),
    [setupManifest, portalMe, capabilities, resolvedHostedCloudIdeUrl],
  );

  const resolvedPrimaryChannel: PrimaryDistributionChannel =
    setupManifest?.primaryDistributionChannel ??
    portalMe?.primaryDistributionChannel ??
    capabilities?.primaryDistributionChannel ??
    'ide_extension';

  const enabledConnectChannels = useMemo<PrimaryDistributionChannel[]>(() => {
    const out: PrimaryDistributionChannel[] = [];
    if (resolvedChannelFlags.ideExtension) out.push('ide_extension');
    if (resolvedChannelFlags.desktopInstaller) out.push('desktop_installer');
    if (resolvedChannelFlags.browserWorkspace) out.push('browser_workspace');
    if (resolvedChannelFlags.pipeToShell) out.push('pipe_to_shell');
    return out;
  }, [resolvedChannelFlags]);

  useEffect(() => {
    if (enabledConnectChannels.length === 0) return;
    const preferred = enabledConnectChannels.includes(resolvedPrimaryChannel)
      ? resolvedPrimaryChannel
      : enabledConnectChannels[0];
    if (!userSelectedChannel || !enabledConnectChannels.includes(activeConnectChannel)) {
      setActiveConnectChannel(preferred);
    }
  }, [
    enabledConnectChannels,
    resolvedPrimaryChannel,
    activeConnectChannel,
    userSelectedChannel,
  ]);

  const currentUserId = currentCtx?.user.userId ?? '';
  // Deep-link support from HTTP 429 error messages: /?mode=portal&action=topup
  useEffect(() => {
    if (!currentCtx) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('action')?.toLowerCase() === 'topup') {
      setTopUpTarget({
        mode: 'request',
        scopeType: 'user',
        scopeId: currentCtx.user.userId,
        scopeName: currentCtx.user.displayName,
        requesterUserId: currentCtx.user.userId,
      });
      params.delete('action');
      const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
    }
  }, [currentCtx]);

  useEffect(() => {
    if (!currentUserId) {
      setMyUsage(null);
      return;
    }
    let cancelled = false;
    void getUsageAnalytics({ scopeType: 'user', scopeId: currentUserId, range: 'mtd' })
      .then((res) => {
        if (!cancelled) setMyUsage(res);
      })
      .catch(() => {
        if (!cancelled) setMyUsage(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currentUserId]);

  async function handleSelfEnroll() {
    setEnrolling(true);
    try {
      const targetTeamId = enrollTeamId || whoami?.defaultTeamId || availableTeams[0]?.teamId;
      const res = await selfEnrollDeveloper({
        ...(targetTeamId ? { teamId: targetTeamId } : {}),
      });
      await onEnrolled?.();
      await loadHierarchy(true, res.user.userId);
      await loadUserKeys(res.user.userId);
      pushToast({
        variant: 'success',
        title: res.created ? 'Developer account enrolled' : 'Account already registered',
        description: res.created
          ? `Signed in as ${res.user.email} ($100/mo, $25/day default quota). You can now mint personal keys.`
          : `Selected existing account for ${res.user.email}.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Self-enrollment failed',
        description: err instanceof Error ? err.message : 'Unable to enroll developer account',
      });
    } finally {
      setEnrolling(false);
    }
  }

  async function handleDownloadMdmConfig(phase: 'phase1' | 'phase2' = 'phase1') {
    if (phase === 'phase1') setDownloadingMdm(true);
    else setDownloadingPhase2Mdm(true);
    try {
      const cfg = await getMdmConfig(phase);
      const blob = new Blob([`${JSON.stringify(cfg, null, 2)}\n`], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = phase === 'phase1' ? 'admin_settings.json' : 'admin_settings.phase2.json';
      a.click();
      URL.revokeObjectURL(url);
      pushToast({
        variant: 'success',
        title: `Downloaded ${a.download}`,
        description: `${phase === 'phase1' ? 'Phase 1' : 'Phase 2 Loopback'} MDM configuration fetched live from Control Plane.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Download failed',
        description:
          err instanceof Error ? err.message : `Unable to fetch /api/v1/ops/mdm-config/${phase}`,
      });
    } finally {
      if (phase === 'phase1') setDownloadingMdm(false);
      else setDownloadingPhase2Mdm(false);
    }
  }

  async function handleGeneratePhase1Key(e: React.FormEvent) {
    e.preventDefault();
    if (!currentCtx) return;
    setIssuingKey(true);
    try {
      const res = await issuePersonalKey({
        userId: currentCtx.user.userId,
        alias: keyAlias.trim() || 'antigravity-dev-key',
        durationDays: Math.max(1, Math.min(90, Math.round(Number(durationDays) || 30))),
      });
      setIssuedResult(res);
      pushToast({
        variant: 'success',
        title: `Issued ${durationDays}-day virtual key`,
        description: `Bound to ${res.hierarchy.buId} / ${res.hierarchy.teamId}. Copy now — shown once.`,
      });
      await loadUserKeys(currentCtx.user.userId);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Key issuance failed',
        description: err instanceof Error ? err.message : 'Unable to generate virtual key',
      });
    } finally {
      setIssuingKey(false);
    }
  }

  async function handleTestPhase2Exchange() {
    if (!currentCtx) return;
    setExchanging(true);
    try {
      const demoPrefix =
        currentCtx.user.idpProvider === 'gcp_cloud_identity' ? 'gcp-demo' : 'entra-demo';
      const res = await exchangeOidcToken({
        userId: currentCtx.user.userId,
        email: currentCtx.user.email,
        idpProvider: currentCtx.user.idpProvider,
        oidcToken: `${demoPrefix}:${currentCtx.user.email}`,
      });
      setBrokerResult(res);
      pushToast({
        variant: 'success',
        title: 'Minted 4-hour memory-only ephemeral key',
        description: `Loopback broker TTL: ${Math.round(res.ttlSeconds / 3600)}h · Zero static key persisted to disk.`,
      });
      await loadUserKeys(currentCtx.user.userId);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'OIDC token exchange failed',
        description: err instanceof Error ? err.message : 'Unable to reach /api/v1/auth/exchange',
      });
    } finally {
      setExchanging(false);
    }
  }

  async function handleOneClickConnect(target: 'ide' | 'desktop') {
    setBootstrappingTarget(target);
    setBootstrapError(null);
    try {
      const res = await createSelfBootstrap();
      setSelfBootstrap({ target, data: res });
      const deepLinkUrl =
        target === 'ide' ? res.deepLinks.antigravityIde : res.deepLinks.desktopApp;
      launchCustomProtocolUrl(deepLinkUrl);
      pushToast({
        variant: 'success',
        title:
          target === 'ide'
            ? 'Opening Antigravity IDE enrollment…'
            : 'Opening Desktop App enrollment…',
        description:
          'Minted a 5-minute single-use bootstrap code. If your browser blocked the prompt, copy the fallback code below.',
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Unable to generate one-click enrollment code';
      setBootstrapError(msg);
      pushToast({
        variant: 'error',
        title: 'One-click connect failed',
        description: msg,
      });
    } finally {
      setBootstrappingTarget(null);
    }
  }

  async function handleRevokeSingleKey(keyId: string) {
    if (!currentCtx) return;
    try {
      await revokePersonalKey(keyId);
      pushToast({
        variant: 'info',
        title: 'Personal virtual key revoked',
        description: 'Key invalidated immediately across gateway workers.',
      });
      await loadUserKeys(currentCtx.user.userId);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Revocation failed',
        description: err instanceof Error ? err.message : 'Unable to revoke key',
      });
    }
  }

  const showIapEnrollBanner = Boolean(
    whoami?.authenticated && whoami.authSource === 'iap' && !whoami.user && whoami.email,
  );

  if (loading && !portalMe && !showIapEnrollBanner) return <LoadingLedger rows={5} />;
  if (error && !portalMe && !showIapEnrollBanner) {
    return <ErrorBanner message={error} onRetry={() => void loadHierarchy(false)} />;
  }

  const iapEnrollBanner = showIapEnrollBanner ? (
    <section
      data-testid="iap-self-enroll-banner"
      className="ledger-surface flex flex-wrap items-center justify-between gap-4 border-accent-border bg-accent-subtle/60 p-4"
    >
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-accent-border bg-surface text-accent">
          <UserPlus className="h-4 w-4" />
        </span>
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <StatusTag label="Google IAP" tone="cobalt" />
            <span className="text-xs font-semibold tracking-wide text-ink-secondary uppercase">
              Self-Serve Developer Enrollment
            </span>
          </div>
          <p className="mt-1 text-sm font-medium text-ink-primary">
            Signed in via Google IAP as{' '}
            <code className="font-mono-tabular font-semibold text-accent">{whoami?.email}</code> —
            Enroll your developer account to track your own budget and mint personal keys
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        {availableTeams.length > 0 ? (
          <select
            id="portal-enroll-team-select"
            data-testid="portal-enroll-team-select"
            aria-label="Select team for self-enrollment"
            value={enrollTeamId || availableTeams[0].teamId}
            onChange={(e) => setEnrollTeamId(e.target.value)}
            className="ledger-input w-56 py-1.5 text-xs"
          >
            {availableTeams.map((t) => (
              <option key={t.teamId} value={t.teamId}>
                {t.teamName} ({t.buName})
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
          className="ledger-btn-primary py-2 text-xs"
        >
          <UserPlus className="h-3.5 w-3.5" />
          {enrolling ? 'Enrolling…' : 'Enroll My Account'}
        </button>
      </div>
    </section>
  ) : null;

  if (!currentCtx) {
    return showIapEnrollBanner ? (
      <div className="space-y-6" data-testid="developer-portal-page">
        {iapEnrollBanner}
      </div>
    ) : (
      <div className="ledger-surface" data-testid="developer-portal-page">
        <EmptyState
          title="No developer profile provisioned yet"
          description="Ask an Org Admin to complete the 4-Step Setup Wizard or provision your account before minting personal virtual keys."
        />
      </div>
    );
  }

  const showDemoPersonaSelector = isDemoSeed && whoami?.user?.role !== 'developer';
  const gatewayUrl =
    setupManifest?.gatewayUrl ??
    portalMe?.gatewayPublicHost ??
    'https://agy-gateway.corp.internal';
  const controlPlaneUrl =
    setupManifest?.controlPlaneUrl ??
    portalMe?.controlPlaneHost ??
    (typeof window !== 'undefined' ? window.location.origin : 'https://ai-portal.corp.internal');
  const normalizedControlPlaneUrl = controlPlaneUrl.replace(/\/+$/, '');
  const setupBaseUrl = (
    portalMe?.setupBaseUrl ??
    capabilities?.setupBaseUrl ??
    `${normalizedControlPlaneUrl}/api/v1/setup`
  ).replace(/\/+$/, '');
  const checksumsUrl = setupManifest?.checksumsUrl ?? `${setupBaseUrl}/checksums.txt`;
  const deploymentProfile =
    setupManifest?.deploymentProfile ??
    portalMe?.deploymentProfile ??
    capabilities?.deploymentProfile ??
    'enterprise';
  const isGovCitizenProfile = deploymentProfile === 'government_citizen';
  const zeroExposureEnabled =
    portalMe?.zeroExposureBrokerEnabled ?? capabilities?.zeroExposureBrokerEnabled ?? true;
  const maxDevicesPerUser =
    portalMe?.maxDevicesPerUser ?? capabilities?.maxDevicesPerUser ?? 2;
  const allowPhase1KeyMinting =
    (portalMe?.allowPhase1StaticKeys ?? capabilities?.allowPhase1StaticKeys ?? true) &&
    !isGovCitizenProfile;

  const extensionPublisherId =
    setupManifest?.extensionPublisherId ??
    portalMe?.extensionPublisherId ??
    capabilities?.extensionPublisherId ??
    'gov-agy.agy-connect';
  const extensionMarketplaceUrl = (
    setupManifest?.extensionMarketplaceUrl ??
    portalMe?.extensionMarketplaceUrl ??
    capabilities?.extensionMarketplaceUrl ??
    ''
  ).trim();
  const vsixArtifact =
    setupManifest?.artifacts.find((a) => a.kind === 'vsix' || a.id === 'extension-vsix') ?? null;
  const vsixDownloadUrl = vsixArtifact?.downloadUrl ?? `${setupBaseUrl}/extension.vsix`;
  const manifestArtifacts = setupManifest?.artifacts ?? [];
  const desktopInstallersForOs =
    desktopOs === 'jetbrains'
      ? []
      : manifestArtifacts.filter(
          (a) => a.kind === 'installer' && a.os === desktopOs && a.available,
        );
  const desktopBinariesForOs =
    desktopOs === 'jetbrains'
      ? []
      : manifestArtifacts.filter(
          (a) => a.kind === 'binary' && a.os === desktopOs && a.available,
        );

  const jetBrainsEnvSnippet = `AGY_LLM_GATEWAY_URL=http://127.0.0.1:8787
AGY_LLM_GATEWAY_API_KEY=agy-connect-local-broker
AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai`;

  const shellInstallCmd =
    shellOs === 'windows'
      ? `irm "${setupBaseUrl}/install.ps1" | iex`
      : `curl -fsSL "${setupBaseUrl}/install.sh" | bash`;
  const shellUninstallCmd =
    shellOs === 'windows'
      ? `irm "${setupBaseUrl}/uninstall.ps1" | iex`
      : `curl -fsSL "${setupBaseUrl}/uninstall.sh" | bash`;
  const revertCliCmd = 'agy-connect revert --yes';
  const revertUnixCmd = `curl -fsSL "${setupBaseUrl}/uninstall.sh" | bash`;
  const revertWindowsCmd = `irm "${setupBaseUrl}/uninstall.ps1" | iex`;
  const activeKeyToken = issuedResult?.apiKey ?? 'sk-agy-xxxxxxxxxxxxxxxxxxxxxxxx';
  const phase2LaunchCommand = [
    `AGY_CONTROL_PLANE_URL="${controlPlaneUrl}" \\`,
    `AGY_REMOTE_GATEWAY_URL="${gatewayUrl}" \\`,
    `python3 client/loopback_helper/agy_auth_helper.py`,
  ].join('\n');

  const setupCommands: Record<SetupOsTab, { label: string; note: string; code: string }> = {
    unix: {
      label: 'macOS / Linux (App + CLI)',
      note: 'Merges gateway + models into ~/.gemini/config/config.json (chmod 600, read by Antigravity Desktop App, VS Code, Visual Studio & agy CLI without sudo) AND saves ~/.config/antigravity/gateway.env.',
      code: `# 1-command unified setup (App + CLI + VS Code — zero sudo required):
bash client/setup/setup_laptop_unix.sh \\
  --gateway-url "${gatewayUrl}" \\
  --api-key "${activeKeyToken}" \\
  --profile ~/.zshrc

# Or paste-only without cloning the repo (includes native Client OTLP tool telemetry):
export AGY_LLM_GATEWAY_URL="${gatewayUrl}"
export AGY_LLM_GATEWAY_API_KEY="${activeKeyToken}"
export AGY_LLM_GATEWAY_WIRE_PROTOCOL="genai"
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT="${gatewayUrl}/agy-otel"
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL="http/json"
export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer ${activeKeyToken}"
agy models && agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."`,
    },
    windows: {
      label: 'Windows (App + CLI)',
      note: 'Merges gateway + models into %USERPROFILE%\\.gemini\\config\\config.json (owner-only ACL, covers Antigravity Desktop App, VS Code, Visual Studio & agy CLI) AND sets User env vars.',
      code: `# 1-command unified setup (App + CLI + VS Code — zero admin elevation required):
.\\client\\setup\\setup_laptop_windows.ps1 \`
  -GatewayUrl "${gatewayUrl}" \`
  -ApiKey "${activeKeyToken}"

# Verify via Antigravity CLI (or open Antigravity Desktop App directly — no sign-in needed):
agy models
agy --model gemini-4-hydrogen -p "What is 2 + 2? Answer with only the digit 4."`,
    },
    jetbrains: {
      label: 'JetBrains / Zed (ACP)',
      note: 'JetBrains IDEs & Zed (ACP 1.3.0+) read MDM admin_settings.json + env vars (they do NOT read ~/.gemini/config/config.json). Set these in IDE Agent Server Environment Variables:',
      code: `# JetBrains Settings → Tools → AI / ACP Agents → Antigravity → Environment Variables:
AGY_LLM_GATEWAY_URL=${gatewayUrl}
AGY_LLM_GATEWAY_API_KEY=${activeKeyToken}
AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai
AGY_LLM_GATEWAY_MODELS=gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-4-argon
AGY_LLM_GATEWAY_TIER_FLASH_LITE=gemini-4-hydrogen
AGY_LLM_GATEWAY_TIER_FLASH=gemini-4-hydrogen
AGY_LLM_GATEWAY_TIER_PRO=gemini-4-neon
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=${gatewayUrl}/agy-otel
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/json
ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer ${activeKeyToken}

# Note: ACP requires wireProtocol "genai" (pinned in MDM admin_settings.json).`,
    },
  };

  function handleDownloadUserConfigJson() {
    const userCfg = {
      gateway: {
        enabled: true,
        url: gatewayUrl,
        apiKey: activeKeyToken,
        wireProtocol: 'genai',
        routeWebFetch: false,
      },
      models: {
        defaultModelId: 'gemini-4-hydrogen',
        list: [
          {
            modelId: 'gemini-4-hydrogen',
            displayName: 'Gemini 4 Hydrogen (Workhorse)',
            provider: 'google',
            supportsThinking: true,
          },
          {
            modelId: 'gemini-4-neon',
            displayName: 'Gemini 4 Neon (Balanced Pro)',
            provider: 'google',
            supportsThinking: true,
          },
          {
            modelId: 'gemini-4-carbon',
            displayName: 'Gemini 4 Carbon (Frontier Reasoning)',
            provider: 'google',
            supportsThinking: true,
          },
          {
            modelId: 'gemini-4-argon',
            displayName: 'Gemini 4 Argon (Frontier Reasoning)',
            provider: 'google',
            supportsThinking: true,
          },
        ],
        tiers: {
          flashLite: ['gemini-4-hydrogen'],
          flash: ['gemini-4-hydrogen'],
          pro: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon'],
        },
      },
    };
    const blob = new Blob([`${JSON.stringify(userCfg, null, 2)}\n`], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'config.json';
    a.click();
    URL.revokeObjectURL(url);
    pushToast({
      variant: 'success',
      title: 'Downloaded ~/.gemini/config/config.json',
      description:
        'Save to ~/.gemini/config/config.json (chmod 600) or %USERPROFILE%\\.gemini\\config\\config.json, then launch Antigravity App, VS Code, or agy directly.',
    });
  }

  return (
    <div className="space-y-6" data-testid="developer-portal-page">
      {/* Pocket Studio Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-[24px] leading-8 font-semibold tracking-[-0.02em] text-ink">
          My Workspace
        </h1>
        <button
          type="button"
          id="portal-request-topup-btn"
          data-testid="portal-request-topup-btn"
          onClick={() =>
            setTopUpTarget({
              mode: 'request',
              scopeType: 'user',
              scopeId: currentCtx.user.userId,
              scopeName: currentCtx.user.displayName,
              requesterUserId: currentCtx.user.userId,
            })
          }
          className="ledger-btn-secondary h-9 text-[13px]"
        >
          <PlusCircle className="size-3.5 text-plot" strokeWidth={1.75} />
          Request Top-Up
        </button>
      </div>

      {iapEnrollBanner}
      {/* SSO Identity & Persona Switch Strip */}
      <section className="ledger-surface flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-full border border-accent-border bg-accent-subtle font-semibold text-accent">
            {currentCtx.user.displayName
              .split(' ')
              .map((p) => p[0])
              .slice(0, 2)
              .join('')}
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-ink-primary">
                {currentCtx.user.displayName}
              </span>
              <StatusTag
                label={formatIdpProviderLabel(currentCtx.user.idpProvider)}
                tone={
                  currentCtx.user.idpProvider === 'standalone_local' ||
                  currentCtx.user.idpProvider === 'self_serve'
                    ? 'neutral'
                    : currentCtx.user.idpProvider === 'gcp_cloud_identity'
                      ? 'healthy'
                      : 'cobalt'
                }
              />
              {whoami?.authenticated &&
              whoami.authSource === 'iap' &&
              whoami.user?.userId === currentCtx.user.userId ? (
                <StatusTag label="Google IAP" tone="healthy" />
              ) : null}
              {whoami?.authenticated &&
              whoami.authSource === 'session' &&
              whoami.user?.userId === currentCtx.user.userId ? (
                <StatusTag label="Session Auth" tone="healthy" />
              ) : null}
              <BudgetStatusTag status={currentCtx.user.status} />
            </div>
            <p className="font-mono-tabular text-[11.5px] text-ink-muted">
              {currentCtx.user.email} · {currentCtx.bu.name} / {currentCtx.team.name} ·{' '}
              {formatRoleLabel(currentCtx.user.role)}
              {currentCtx.team.expiresAt
                ? ` · Grant ends ${formatDateTime(currentCtx.team.expiresAt)}`
                : ''}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {showDemoPersonaSelector && demoUsers.length > 0 ? (
            <>
              <label htmlFor="portal-persona-select" className="text-xs font-medium text-ink-muted">
                Preview as:
              </label>
              <select
                id="portal-persona-select"
                data-testid="portal-persona-select"
                value={selectedUserId}
                onChange={(e) => setSelectedUserId(e.target.value)}
                className="ledger-input w-56 py-1.5 text-xs"
              >
                {demoUsers.map((item) => (
                  <option key={item.userId} value={item.userId}>
                    {item.displayName} ({item.teamName})
                  </option>
                ))}
              </select>
            </>
          ) : null}
        </div>
      </section>

      {/* Connect Antigravity (Zero-Key-Exposure, Citizen-Safe Distribution Channels) */}
      {zeroExposureEnabled ? (
        <section
          data-testid="portal-zero-exposure-connect"
          className="ledger-surface space-y-5 p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line pb-3.5">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <Laptop className="h-4 w-4 text-plot" strokeWidth={1.75} />
                <h2 className="text-[15px] font-semibold text-ink">
                  Connect Antigravity (Zero-Key-Exposure)
                </h2>
              </div>
              <p className="mt-0.5 text-xs text-mid">
                Zero-terminal hardware-bound DPoP enrollment — your personal config is backed up
                automatically and zero static API keys ever touch disk.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusTag label="ZERO STATIC KEY" tone="healthy" mono />
              {isGovCitizenProfile ? (
                <StatusTag label="CITIZEN PROFILE" tone="cobalt" mono />
              ) : null}
            </div>
          </div>

          {enabledConnectChannels.length === 0 ? (
            <div
              data-testid="portal-no-distribution-channels"
              className="rounded-lg border border-line bg-paper px-4 py-5 text-center text-xs text-mid"
            >
              No self-serve client distribution channels are currently enabled by your administrator.
              Contact IT if your workstation is provisioned via MDM.
            </div>
          ) : (
            <div className="space-y-4">
              {/* Admin-Enabled Distribution Channel Tabs */}
              <div
                role="tablist"
                aria-label="Antigravity connection channels"
                data-testid="portal-connect-channel-tabs"
                className="flex flex-wrap gap-1.5 rounded-lg border border-line bg-paper p-1"
              >
                {enabledConnectChannels.map((channel) => {
                  const isActive = activeConnectChannel === channel;
                  const isPrimary = resolvedPrimaryChannel === channel;
                  const meta =
                    channel === 'ide_extension'
                      ? {
                          label: 'Antigravity IDE Extension',
                          badge: isPrimary ? 'Recommended' : null,
                          icon: Puzzle,
                        }
                      : channel === 'desktop_installer'
                        ? {
                            label: 'Desktop Installer (IDE + CLI)',
                            badge: isPrimary ? 'Primary' : null,
                            icon: Download,
                          }
                        : channel === 'browser_workspace'
                          ? {
                              label: 'Browser Cloud Workspace',
                              badge: isPrimary ? 'Primary' : 'Zero Install',
                              icon: Cloud,
                            }
                          : {
                              label: 'Shell Script (Dev Lab Only)',
                              badge: 'Internal Only',
                              icon: Terminal,
                            };
                  const Icon = meta.icon;
                  return (
                    <button
                      key={channel}
                      type="button"
                      id={`portal-channel-tab-${channel}`}
                      data-testid={`portal-channel-tab-${channel}`}
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => {
                        setActiveConnectChannel(channel);
                        setUserSelectedChannel(true);
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                        isActive
                          ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                          : 'text-mid hover:text-ink'
                      }`}
                    >
                      <Icon
                        className={`h-3.5 w-3.5 ${
                          channel === 'pipe_to_shell'
                            ? 'text-status-alert'
                            : isActive
                              ? 'text-plot'
                              : 'text-muted'
                        }`}
                        strokeWidth={1.75}
                      />
                      <span>{meta.label}</span>
                      {meta.badge ? (
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            channel === 'pipe_to_shell'
                              ? 'bg-status-alert-bg text-status-alert'
                              : 'bg-accent-subtle text-blue-5'
                          }`}
                        >
                          {meta.badge}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {bootstrapError ? (
                <div className="rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3.5 py-2.5 text-xs text-status-blocked">
                  {bootstrapError}
                </div>
              ) : null}

              {/* TAB 1: Antigravity IDE Extension (Zero-Terminal, Recommended) */}
              {activeConnectChannel === 'ide_extension' ? (
                <div
                  data-testid="portal-channel-panel-ide_extension"
                  className="space-y-4 rounded-xl border border-line bg-paper p-4"
                >
                  <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                    {/* Step 1: Install Extension */}
                    <div className="flex flex-col justify-between space-y-3 rounded-lg border border-line bg-card p-4">
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono-tabular text-[11px] font-semibold tracking-wider text-plot uppercase">
                            Step 1 · Install Extension
                          </span>
                          {vsixArtifact?.available ? (
                            <StatusTag
                              label={`VSIX READY · ${formatArtifactBytes(vsixArtifact.sizeBytes)}`}
                              tone="healthy"
                              mono
                            />
                          ) : null}
                        </div>
                        <p className="text-xs leading-relaxed text-mid">
                          {extensionMarketplaceUrl
                            ? 'Install the official Antigravity Connect extension from Open VSX Marketplace, or download the verified offline .vsix package.'
                            : 'Download the verified agy-connect.vsix extension package and install it directly inside Antigravity IDE.'}
                        </p>

                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          {extensionMarketplaceUrl ? (
                            <>
                              <a
                                href={extensionMarketplaceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                data-testid="btn-open-vsx-marketplace"
                                className="ledger-btn-primary text-xs"
                              >
                                <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                                Install from Open VSX
                              </a>
                              <a
                                href={vsixDownloadUrl}
                                download="agy-connect.vsix"
                                data-testid="btn-download-vsix"
                                className="ledger-btn-secondary text-xs"
                              >
                                <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                                Download .vsix
                              </a>
                            </>
                          ) : (
                            <a
                              href={vsixDownloadUrl}
                              download="agy-connect.vsix"
                              data-testid="btn-download-vsix"
                              className="ledger-btn-primary text-xs"
                            >
                              <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                              Download agy-connect.vsix
                            </a>
                          )}
                        </div>

                        {!extensionMarketplaceUrl ? (
                          <ol className="list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed text-mid">
                            <li>
                              Open Antigravity IDE → <strong className="text-ink">Extensions</strong>{' '}
                              (<code className="font-mono-tabular text-ink">⇧⌘X</code> /{' '}
                              <code className="font-mono-tabular text-ink">Ctrl+Shift+X</code>).
                            </li>
                            <li>
                              Click <code className="font-mono-tabular text-ink">...</code> →{' '}
                              <strong className="text-ink">Install from VSIX…</strong> and select{' '}
                              <code className="font-mono-tabular text-ink">agy-connect.vsix</code>.
                            </li>
                          </ol>
                        ) : null}
                      </div>

                      {/* Verified SHA-256 Checksum */}
                      {vsixArtifact?.sha256 ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-paper px-2.5 py-2 text-[11px]">
                          <span className="truncate font-mono-tabular text-muted" title={vsixArtifact.sha256}>
                            SHA-256: <strong className="text-ink">{vsixArtifact.sha256.slice(0, 16)}…</strong>
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                const sha = vsixArtifact?.sha256;
                                if (!sha) return;
                                void navigator.clipboard.writeText(sha);
                                setCopiedShaId('vsix');
                                window.setTimeout(() => setCopiedShaId(null), 1600);
                              }}
                              className="inline-flex items-center gap-1 rounded border border-line bg-card px-1.5 py-0.5 font-medium text-mid hover:text-ink"
                            >
                              {copiedShaId === 'vsix' ? (
                                <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                              ) : (
                                <Copy className="h-3 w-3" strokeWidth={1.75} />
                              )}
                              {copiedShaId === 'vsix' ? 'Copied' : 'Copy SHA-256'}
                            </button>
                            <a
                              href={checksumsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="font-mono-tabular text-[10.5px] text-plot hover:underline"
                            >
                              checksums.txt
                            </a>
                          </div>
                        </div>
                      ) : null}
                    </div>

                    {/* Step 2: 1-Click Connect Antigravity IDE */}
                    <div className="flex flex-col justify-between space-y-3 rounded-lg border border-line bg-card p-4">
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono-tabular text-[11px] font-semibold tracking-wider text-plot uppercase">
                            Step 2 · 1-Click Connect
                          </span>
                          <StatusTag label="5-MIN SINGLE-USE CODE" tone="cobalt" mono />
                        </div>
                        <p className="text-xs leading-relaxed text-mid">
                          Mints a single-use enrollment code and launches{' '}
                          <code className="font-mono-tabular text-ink">
                            antigravity://{extensionPublisherId}/enroll
                          </code>{' '}
                          to bind a Keychain P-256 key inside Antigravity IDE automatically.
                        </p>

                        <button
                          type="button"
                          id="btn-connect-ide-1click"
                          data-testid="btn-connect-ide-1click"
                          disabled={
                            bootstrappingTarget !== null || currentCtx.user.userStatus !== 'active'
                          }
                          onClick={() => void handleOneClickConnect('ide')}
                          className="ledger-btn-primary w-full py-2.5 text-xs"
                        >
                          <Zap className="h-3.5 w-3.5" strokeWidth={1.75} />
                          {bootstrappingTarget === 'ide'
                            ? 'Minting Single-Use Enrollment Link…'
                            : 'Connect Antigravity IDE (1-Click)'}
                        </button>

                        {/* Calm Fallback Panel when Browser Popup is Blocked */}
                        {selfBootstrap && selfBootstrap.target === 'ide' ? (
                          <div
                            data-testid="portal-bootstrap-fallback-ide"
                            className="space-y-2 rounded-lg border border-accent-border bg-accent-subtle/45 p-3 text-[11.5px]"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-semibold text-ink">
                                Didn&apos;t open automatically?
                              </span>
                              <span className="font-mono-tabular text-[10.5px] text-mid">
                                Expires {formatDateTime(selfBootstrap.data.expiresAt)}
                              </span>
                            </div>
                            <p className="text-mid">
                              Copy this temporary code into Antigravity IDE&apos;s{' '}
                              <strong className="text-ink">AI Grant → Paste Enrollment Code</strong>{' '}
                              prompt, or click launch again:
                            </p>
                            <div className="flex items-center gap-1.5">
                              <code className="flex-1 truncate rounded border border-line bg-card px-2 py-1 font-mono-tabular text-[11px] font-semibold text-ink">
                                {selfBootstrap.data.bootstrapCode}
                              </code>
                              <button
                                type="button"
                                onClick={() => {
                                  const code = selfBootstrap?.data.bootstrapCode;
                                  if (!code) return;
                                  void navigator.clipboard.writeText(code);
                                  setCopiedBootstrapCode(true);
                                  window.setTimeout(() => setCopiedBootstrapCode(false), 1800);
                                }}
                                className="ledger-btn-secondary px-2 py-1 text-[11px]"
                              >
                                {copiedBootstrapCode ? (
                                  <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                                ) : (
                                  <Copy className="h-3 w-3" strokeWidth={1.75} />
                                )}
                                {copiedBootstrapCode ? 'Copied' : 'Copy Code'}
                              </button>
                            </div>
                            <div className="flex flex-wrap items-center gap-3 pt-0.5">
                              <a
                                href={selfBootstrap.data.deepLinks.antigravityIde}
                                className="inline-flex items-center gap-1 font-medium text-plot hover:underline"
                              >
                                <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                                Launch antigravity:// again
                              </a>
                              <button
                                type="button"
                                onClick={() => {
                                  const link = selfBootstrap?.data.deepLinks.antigravityIde;
                                  if (!link) return;
                                  void navigator.clipboard.writeText(link);
                                  setCopiedDeepLink(true);
                                  window.setTimeout(() => setCopiedDeepLink(false), 1800);
                                }}
                                className="text-mid hover:text-ink"
                              >
                                {copiedDeepLink ? 'Deep link copied' : 'Copy deep link URL'}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </div>

                      <p className="border-t border-line pt-2.5 text-[11.5px] text-mid">
                        <strong className="font-semibold text-ink">Clean Revert:</strong> Click{' '}
                        <strong className="text-ink">AI Grant</strong> in Antigravity IDE&apos;s
                        bottom status bar →{' '}
                        <strong className="text-ink">Disconnect &amp; Restore Original Config</strong>.
                      </p>
                    </div>
                  </div>
                </div>
              ) : null}

              {/* TAB 2: Signed Desktop Installer (OS-Aware, IDE + CLI) */}
              {activeConnectChannel === 'desktop_installer' ? (
                <div
                  data-testid="portal-channel-panel-desktop_installer"
                  className="space-y-4 rounded-xl border border-line bg-paper p-4"
                >
                  {/* OS Switcher */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div
                      role="tablist"
                      aria-label="Desktop installer operating system"
                      className="inline-flex flex-wrap rounded-md border border-line bg-card p-0.5"
                    >
                      {(
                        [
                          { id: 'macos' as DesktopOsTab, label: 'macOS' },
                          { id: 'windows' as DesktopOsTab, label: 'Windows' },
                          { id: 'linux' as DesktopOsTab, label: 'Linux' },
                          { id: 'jetbrains' as DesktopOsTab, label: 'JetBrains / Zed' },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          id={`portal-desktop-os-${tab.id}`}
                          data-testid={`portal-desktop-os-${tab.id}`}
                          role="tab"
                          aria-selected={desktopOs === tab.id}
                          onClick={() => setDesktopOs(tab.id)}
                          className={`rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                            desktopOs === tab.id
                              ? 'bg-well text-ink'
                              : 'text-mid hover:text-ink'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    <a
                      href={checksumsUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-mono-tabular text-[11px] text-plot hover:underline"
                    >
                      View SHA-256 checksums.txt
                    </a>
                  </div>

                  {desktopOs === 'jetbrains' ? (
                    <div className="space-y-3 rounded-lg border border-line bg-card p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h3 className="text-xs font-semibold text-ink">
                            JetBrains IDEs &amp; Zed (ACP Local Broker)
                          </h3>
                          <p className="mt-0.5 text-[11.5px] text-mid">
                            First install and connect via macOS, Windows, or Linux above so{' '}
                            <code className="font-mono-tabular text-ink">agy-connect</code> runs on{' '}
                            <code className="font-mono-tabular text-ink">127.0.0.1:8787</code>,
                            then add these Agent Server environment variables:
                          </p>
                        </div>
                        <button
                          type="button"
                          id="btn-copy-jetbrains-env"
                          data-testid="btn-copy-jetbrains-env"
                          onClick={() => {
                            void navigator.clipboard.writeText(jetBrainsEnvSnippet);
                            setCopiedJetBrainsCmd(true);
                            window.setTimeout(() => setCopiedJetBrainsCmd(false), 1800);
                          }}
                          className="ledger-btn-secondary px-2.5 py-1 text-xs"
                        >
                          {copiedJetBrainsCmd ? (
                            <Check className="h-3.5 w-3.5 text-positive" strokeWidth={1.75} />
                          ) : (
                            <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                          )}
                          {copiedJetBrainsCmd ? 'Copied' : 'Copy Env Vars'}
                        </button>
                      </div>

                      <pre
                        data-testid="portal-jetbrains-snippet"
                        className="overflow-x-auto rounded-lg border border-line bg-paper px-3.5 py-3 font-mono-tabular text-[12px] leading-relaxed text-ink"
                      >
                        {jetBrainsEnvSnippet}
                      </pre>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                      {/* Step 1: Download Signed Package or Verified Binary */}
                      <div className="flex flex-col justify-between space-y-3 rounded-lg border border-line bg-card p-4">
                        <div className="space-y-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono-tabular text-[11px] font-semibold tracking-wider text-plot uppercase">
                              Step 1 · Install Desktop Helper
                            </span>
                            <StatusTag
                              label={
                                desktopInstallersForOs.length > 0
                                  ? 'SIGNED PACKAGE READY'
                                  : 'VERIFIED BINARY'
                              }
                              tone={desktopInstallersForOs.length > 0 ? 'healthy' : 'cobalt'}
                              mono
                            />
                          </div>

                          {desktopInstallersForOs.length > 0 ? (
                            <div className="space-y-2.5">
                              <p className="text-xs leading-relaxed text-mid">
                                Download and double-click the signed native installer. It registers{' '}
                                <code className="font-mono-tabular text-ink">agy-connect://</code>{' '}
                                and configures Antigravity App, VS Code, and CLI without touching a
                                terminal.
                              </p>
                              <div className="space-y-2">
                                {desktopInstallersForOs.map((art) => (
                                  <div
                                    key={art.id}
                                    className="space-y-1.5 rounded-lg border border-line bg-paper p-2.5"
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                      <a
                                        href={art.downloadUrl}
                                        download={art.filename}
                                        data-testid={`btn-download-pkg-${art.id}`}
                                        className="ledger-btn-primary py-1.5 text-xs"
                                      >
                                        <Download className="h-3.5 w-3.5" strokeWidth={1.75} />
                                        {formatDesktopArtifactLabel(art)}
                                        {art.sizeBytes ? (
                                          <span className="font-mono-tabular text-[10.5px] opacity-85">
                                            ({formatArtifactBytes(art.sizeBytes)})
                                          </span>
                                        ) : null}
                                      </a>
                                      {art.sha256 ? (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            if (!art.sha256) return;
                                            void navigator.clipboard.writeText(art.sha256);
                                            setCopiedShaId(art.id);
                                            window.setTimeout(() => setCopiedShaId(null), 1600);
                                          }}
                                          className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-1 text-[10.5px] font-medium text-mid hover:text-ink"
                                        >
                                          {copiedShaId === art.id ? (
                                            <Check
                                              className="h-3 w-3 text-positive"
                                              strokeWidth={1.75}
                                            />
                                          ) : (
                                            <Copy className="h-3 w-3" strokeWidth={1.75} />
                                          )}
                                          {copiedShaId === art.id ? 'Copied' : 'Copy SHA-256'}
                                        </button>
                                      ) : null}
                                    </div>
                                    {art.sha256 ? (
                                      <p className="truncate font-mono-tabular text-[10.5px] text-muted">
                                        SHA-256: {art.sha256}
                                      </p>
                                    ) : null}
                                  </div>
                                ))}
                              </div>
                            </div>
                          ) : (
                            <div className="space-y-2.5">
                              <p className="text-xs leading-relaxed text-mid">
                                {desktopOs === 'macos'
                                  ? 'Signed macOS .pkg installers and Homebrew casks are published by multi-OS Release CI. Download the SHA-256 verified standalone agy-connect binary below (zero shell scripts):'
                                  : desktopOs === 'windows'
                                    ? 'Signed Windows .msi installers and winget packages are published by multi-OS Release CI. Download the SHA-256 verified standalone agy-connect.exe binary below (zero PowerShell scripts):'
                                    : 'Signed .deb and .rpm packages are published by Release CI. Download the SHA-256 verified standalone agy-connect binary below (zero shell scripts):'}
                              </p>

                              {desktopBinariesForOs.length > 0 ? (
                                <div className="space-y-2">
                                  {desktopBinariesForOs.map((bin) => (
                                    <div
                                      key={bin.id}
                                      className="space-y-1.5 rounded-lg border border-line bg-paper p-2.5"
                                    >
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <a
                                          href={bin.downloadUrl}
                                          download={bin.filename}
                                          data-testid={`btn-download-bin-${bin.id}`}
                                          className="ledger-btn-secondary py-1.5 text-xs"
                                        >
                                          <Download
                                            className="h-3.5 w-3.5 text-plot"
                                            strokeWidth={1.75}
                                          />
                                          {formatDesktopArtifactLabel(bin)}
                                          {bin.sizeBytes ? (
                                            <span className="font-mono-tabular text-[10.5px] text-muted">
                                              · {formatArtifactBytes(bin.sizeBytes)}
                                            </span>
                                          ) : null}
                                        </a>
                                        {bin.sha256 ? (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              if (!bin.sha256) return;
                                              void navigator.clipboard.writeText(bin.sha256);
                                              setCopiedShaId(bin.id);
                                              window.setTimeout(() => setCopiedShaId(null), 1600);
                                            }}
                                            className="inline-flex items-center gap-1 rounded border border-line bg-card px-2 py-1 text-[10.5px] font-medium text-mid hover:text-ink"
                                          >
                                            {copiedShaId === bin.id ? (
                                              <Check
                                                className="h-3 w-3 text-positive"
                                                strokeWidth={1.75}
                                              />
                                            ) : (
                                              <Copy className="h-3 w-3" strokeWidth={1.75} />
                                            )}
                                            {copiedShaId === bin.id ? 'Copied' : 'Copy SHA-256'}
                                          </button>
                                        ) : null}
                                      </div>
                                      {bin.sha256 ? (
                                        <p className="truncate font-mono-tabular text-[10.5px] text-muted">
                                          SHA-256: {bin.sha256}
                                        </p>
                                      ) : null}
                                    </div>
                                  ))}
                                </div>
                              ) : (
                                <p className="rounded-lg border border-line bg-paper px-3 py-2.5 text-[11.5px] text-mid">
                                  No prebuilt desktop packages or binaries for {desktopOs} are
                                  mounted on this server yet. Ask your administrator to mount the
                                  signed Release artifacts or use the Antigravity IDE Extension tab.
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Step 2: 1-Click Connect Desktop App */}
                      <div className="flex flex-col justify-between space-y-3 rounded-lg border border-line bg-card p-4">
                        <div className="space-y-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono-tabular text-[11px] font-semibold tracking-wider text-plot uppercase">
                              Step 2 · 1-Click Connect
                            </span>
                            <StatusTag label="agy-connect://" tone="cobalt" mono />
                          </div>
                          <p className="text-xs leading-relaxed text-mid">
                            After installing, click below to mint a 5-minute single-use code and
                            open <code className="font-mono-tabular text-ink">agy-connect://enroll</code>{' '}
                            to bind your OS Keychain / Credential Manager key automatically.
                          </p>

                          <button
                            type="button"
                            id="btn-connect-desktop-1click"
                            data-testid="btn-connect-desktop-1click"
                            disabled={
                              bootstrappingTarget !== null ||
                              currentCtx.user.userStatus !== 'active'
                            }
                            onClick={() => void handleOneClickConnect('desktop')}
                            className="ledger-btn-primary w-full py-2.5 text-xs"
                          >
                            <Zap className="h-3.5 w-3.5" strokeWidth={1.75} />
                            {bootstrappingTarget === 'desktop'
                              ? 'Minting Single-Use Enrollment Link…'
                              : 'Connect Desktop App (1-Click)'}
                          </button>

                          {selfBootstrap && selfBootstrap.target === 'desktop' ? (
                            <div
                              data-testid="portal-bootstrap-fallback-desktop"
                              className="space-y-2 rounded-lg border border-accent-border bg-accent-subtle/45 p-3 text-[11.5px]"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                <span className="font-semibold text-ink">
                                  Didn&apos;t open automatically?
                                </span>
                                <span className="font-mono-tabular text-[10.5px] text-mid">
                                  Expires {formatDateTime(selfBootstrap.data.expiresAt)}
                                </span>
                              </div>
                              <p className="text-mid">
                                Launch the link again or pass this single-use code to{' '}
                                <code className="font-mono-tabular text-ink">agy-connect login --code</code>:
                              </p>
                              <div className="flex items-center gap-1.5">
                                <code className="flex-1 truncate rounded border border-line bg-card px-2 py-1 font-mono-tabular text-[11px] font-semibold text-ink">
                                  {selfBootstrap.data.bootstrapCode}
                                </code>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const code = selfBootstrap?.data.bootstrapCode;
                                    if (!code) return;
                                    void navigator.clipboard.writeText(code);
                                    setCopiedBootstrapCode(true);
                                    window.setTimeout(() => setCopiedBootstrapCode(false), 1800);
                                  }}
                                  className="ledger-btn-secondary px-2 py-1 text-[11px]"
                                >
                                  {copiedBootstrapCode ? (
                                    <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                                  ) : (
                                    <Copy className="h-3 w-3" strokeWidth={1.75} />
                                  )}
                                  {copiedBootstrapCode ? 'Copied' : 'Copy Code'}
                                </button>
                              </div>
                              <div className="flex flex-wrap items-center gap-3 pt-0.5">
                                <a
                                  href={selfBootstrap.data.deepLinks.desktopApp}
                                  className="inline-flex items-center gap-1 font-medium text-plot hover:underline"
                                >
                                  <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                                  Launch agy-connect:// again
                                </a>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const link = selfBootstrap?.data.deepLinks.desktopApp;
                                    if (!link) return;
                                    void navigator.clipboard.writeText(link);
                                    setCopiedDeepLink(true);
                                    window.setTimeout(() => setCopiedDeepLink(false), 1800);
                                  }}
                                  className="text-mid hover:text-ink"
                                >
                                  {copiedDeepLink ? 'Deep link copied' : 'Copy deep link URL'}
                                </button>
                              </div>
                            </div>
                          ) : null}
                        </div>

                        <p className="border-t border-line pt-2.5 text-[11.5px] text-mid">
                          <strong className="font-semibold text-ink">Clean Revert:</strong> Uninstall
                          via OS Apps / Programs or run{' '}
                          <code className="font-mono-tabular text-ink">agy-connect revert --yes</code>.
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              ) : null}

              {/* TAB 3: Browser Cloud Workspace (Zero Local Install) */}
              {activeConnectChannel === 'browser_workspace' && resolvedHostedCloudIdeUrl ? (
                <div
                  data-testid="portal-channel-panel-browser_workspace"
                  className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-line bg-paper p-5"
                >
                  <div className="max-w-2xl space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Cloud className="h-4 w-4 text-plot" strokeWidth={1.75} />
                      <h3 className="text-sm font-semibold text-ink">
                        Browser Cloud Workspace
                      </h3>
                      <StatusTag label="ZERO LOCAL INSTALL" tone="healthy" mono />
                    </div>
                    <p className="text-xs leading-relaxed text-mid">
                      Code directly in your browser using your organization&apos;s hosted Cloud IDE
                      with zero local downloads, zero admin permissions, and zero changes to your
                      device configuration.
                    </p>
                    <p className="font-mono-tabular text-[11px] text-muted">
                      Workspace endpoint: {resolvedHostedCloudIdeUrl}
                    </p>
                  </div>

                  <a
                    href={resolvedHostedCloudIdeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    id="btn-launch-browser-workspace"
                    data-testid="btn-launch-browser-workspace"
                    className="ledger-btn-primary py-2.5 text-xs"
                  >
                    <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Launch Browser Workspace
                  </a>
                </div>
              ) : null}

              {/* TAB 4: Shell Script (Internal Developer Lab Only — shown ONLY when allowPipeToShellInstallers === true) */}
              {activeConnectChannel === 'pipe_to_shell' && resolvedChannelFlags.pipeToShell ? (
                <div
                  data-testid="portal-channel-panel-pipe_to_shell"
                  className="space-y-3 rounded-xl border border-status-alert-border bg-status-alert-bg/25 p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusTag label="INTERNAL DEVELOPER ONLY" tone="alert" mono />
                      <span className="text-xs text-mid">
                        Dev lab opt-in enabled by administrator. Prefer the IDE Extension or signed
                        Desktop Installer for general users.
                      </span>
                    </div>

                    <div
                      role="tablist"
                      aria-label="Shell script platform"
                      className="inline-flex rounded-md border border-line bg-card p-0.5"
                    >
                      {(
                        [
                          { id: 'unix' as ShellScriptOsTab, label: 'macOS / Linux' },
                          { id: 'windows' as ShellScriptOsTab, label: 'Windows PowerShell' },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={shellOs === tab.id}
                          onClick={() => setShellOs(tab.id)}
                          className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            shellOs === tab.id ? 'bg-well text-ink' : 'text-mid hover:text-ink'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    <div className="space-y-1.5 rounded-lg border border-line bg-card p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-ink">
                          Install &amp; Enroll ({shellOs === 'windows' ? 'PowerShell' : 'Bash'})
                        </span>
                        <button
                          type="button"
                          id="btn-copy-connect-cmd"
                          data-testid="btn-copy-connect-cmd"
                          onClick={() => {
                            void navigator.clipboard.writeText(shellInstallCmd);
                            setCopiedShellCmd('install');
                            window.setTimeout(() => setCopiedShellCmd(null), 1800);
                          }}
                          className="ledger-btn-secondary px-2 py-0.5 text-[11px]"
                        >
                          {copiedShellCmd === 'install' ? (
                            <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                          ) : (
                            <Copy className="h-3 w-3" strokeWidth={1.75} />
                          )}
                          {copiedShellCmd === 'install' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      <pre
                        data-testid="portal-connect-command"
                        className="overflow-x-auto rounded border border-line bg-paper px-3 py-2.5 font-mono-tabular text-[11.5px] text-ink"
                      >
                        {shellInstallCmd}
                      </pre>
                    </div>

                    <div className="space-y-1.5 rounded-lg border border-line bg-card p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-ink">
                          Clean Revert ({shellOs === 'windows' ? 'PowerShell' : 'Bash'})
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard.writeText(shellUninstallCmd);
                            setCopiedShellCmd('uninstall');
                            window.setTimeout(() => setCopiedShellCmd(null), 1800);
                          }}
                          className="ledger-btn-secondary px-2 py-0.5 text-[11px]"
                        >
                          {copiedShellCmd === 'uninstall' ? (
                            <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                          ) : (
                            <Copy className="h-3 w-3" strokeWidth={1.75} />
                          )}
                          {copiedShellCmd === 'uninstall' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      <pre className="overflow-x-auto rounded border border-line bg-paper px-3 py-2.5 font-mono-tabular text-[11.5px] text-ink">
                        {shellUninstallCmd}
                      </pre>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {/* Inline Clean Revert Disclosure */}
          <div className="rounded-lg border border-line bg-paper/75">
            <button
              type="button"
              id="portal-revert-toggle"
              data-testid="portal-revert-toggle"
              aria-expanded={revertOpen}
              onClick={() => setRevertOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-mid transition-colors hover:text-ink"
            >
              <span className="inline-flex items-center gap-2">
                <RotateCcw className="h-3.5 w-3.5 text-muted" strokeWidth={1.75} />
                <span>Need to switch back? Clean Revert &amp; Restore Original Config</span>
              </span>
              {revertOpen ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted" strokeWidth={1.75} />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted" strokeWidth={1.75} />
              )}
            </button>

            {revertOpen ? (
              <div
                data-testid="portal-revert-panel"
                className="space-y-3 border-t border-line bg-card px-4 py-3.5 text-xs"
              >
                <p className="leading-relaxed text-mid">
                  Your original{' '}
                  <code className="font-mono-tabular text-ink">~/.gemini/config/config.json</code>{' '}
                  (or{' '}
                  <code className="font-mono-tabular text-ink">
                    %USERPROFILE%\.gemini\config\config.json
                  </code>{' '}
                  on Windows) is backed up automatically before enrollment. Reverting stops local
                  token rotation, removes gateway overrides, and restores your previous personal
                  configuration cleanly.
                </p>

                <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                  <div className="rounded-lg border border-line bg-paper p-3">
                    <span className="block text-[11px] font-semibold text-ink">
                      In Antigravity IDE Extension (Zero Terminal)
                    </span>
                    <p className="mt-1 text-[11.5px] leading-relaxed text-mid">
                      Click <strong className="text-ink">AI Grant</strong> in Antigravity
                      IDE&apos;s bottom status bar →{' '}
                      <strong className="text-ink">Disconnect &amp; Restore Original Config</strong>.
                    </p>
                  </div>

                  <div className="rounded-lg border border-line bg-paper p-3">
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-ink">
                        Desktop App / CLI Clean Revert
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard.writeText(revertCliCmd);
                          setCopiedRevertKey('cli');
                          window.setTimeout(() => setCopiedRevertKey(null), 1800);
                        }}
                        className="inline-flex items-center gap-1 rounded border border-line bg-card px-1.5 py-0.5 text-[10.5px] font-medium text-mid hover:text-ink"
                      >
                        {copiedRevertKey === 'cli' ? (
                          <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                        ) : (
                          <Copy className="h-3 w-3" strokeWidth={1.75} />
                        )}
                        {copiedRevertKey === 'cli' ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <p className="mb-1.5 text-[11.5px] text-mid">
                      Uninstall via OS Apps / Programs, or run:
                    </p>
                    <code className="block overflow-x-auto font-mono-tabular text-[11px] text-ink">
                      {revertCliCmd}
                    </code>
                  </div>
                </div>

                {resolvedChannelFlags.pipeToShell ? (
                  <div className="grid grid-cols-1 gap-2.5 border-t border-line pt-3 lg:grid-cols-2">
                    {[
                      { key: 'unix', label: 'Dev Lab: macOS / Linux Revert', cmd: revertUnixCmd },
                      {
                        key: 'win',
                        label: 'Dev Lab: Windows PowerShell Revert',
                        cmd: revertWindowsCmd,
                      },
                    ].map((item) => (
                      <div
                        key={item.key}
                        className="rounded-lg border border-line bg-paper p-2.5"
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-mid">{item.label}</span>
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard.writeText(item.cmd);
                              setCopiedRevertKey(item.key);
                              window.setTimeout(() => setCopiedRevertKey(null), 1800);
                            }}
                            className="inline-flex items-center gap-1 rounded border border-line bg-card px-1.5 py-0.5 text-[10.5px] font-medium text-mid hover:text-ink"
                          >
                            {copiedRevertKey === item.key ? (
                              <Check className="h-3 w-3 text-positive" strokeWidth={1.75} />
                            ) : (
                              <Copy className="h-3 w-3" strokeWidth={1.75} />
                            )}
                            {copiedRevertKey === item.key ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        <code className="block overflow-x-auto font-mono-tabular text-[11px] text-ink">
                          {item.cmd}
                        </code>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Embedded Self-Service Enrolled Laptops Panel */}
          <div className="border-t border-line pt-4">
            <EnrolledDevicesPanel
              mode="self"
              userId={currentCtx.user.userId}
              userRole={currentCtx.user.role}
              maxDevicesPerUser={maxDevicesPerUser}
              initialDevices={portalMe?.enrolledDevices}
              onDeviceRevoked={() => void loadHierarchy(true)}
            />
          </div>
        </section>
      ) : null}

      {/* Personal & Inherited Quota Strip */}
      <section
        aria-label="Personal and team budget status"
        className="ledger-surface grid grid-cols-1 overflow-hidden md:grid-cols-2 xl:grid-cols-4"
      >
        <div className="border-b border-border p-4 md:border-r xl:border-b-0">
          <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <span>My Daily Guardrail</span>
            <span className="font-mono-tabular text-ink-secondary">
              {currentCtx.user.dailyUtilizationPct !== null
                ? formatPercent(currentCtx.user.dailyUtilizationPct)
                : '—'}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary">
            {formatCurrency(currentCtx.user.dailySpendUsd, 2)}{' '}
            <span className="text-xs font-normal text-ink-muted">
              / {currentCtx.user.dailyLimitUsd !== null ? formatCurrency(currentCtx.user.dailyLimitUsd, 0) : '∞'}
            </span>
          </p>
          <div className="mt-2.5">
            <BudgetBar utilizationPct={currentCtx.user.dailyUtilizationPct ?? 0} compact />
          </div>
        </div>

        <div className="border-b border-border p-4 xl:border-r xl:border-b-0">
          <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <span>My Monthly Quota</span>
            <span className="font-mono-tabular text-ink-secondary">
              {formatPercent(currentCtx.user.utilizationPct)}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary">
            {formatCurrency(currentCtx.user.monthlySpendUsd, 2)}{' '}
            <span className="text-xs font-normal text-ink-muted">
              / {formatCurrency(currentCtx.user.effectiveLimitUsd, 0)}
            </span>
          </p>
          <div className="mt-2.5">
            <BudgetBar
              utilizationPct={currentCtx.user.utilizationPct}
              status={currentCtx.user.status}
              compact
            />
          </div>
        </div>

        <div className="border-b border-border p-4 md:border-r md:border-b-0">
          <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <span>Team Pool ({currentCtx.team.name})</span>
            <span className="font-mono-tabular text-ink-secondary">
              {formatPercent(currentCtx.team.utilizationPct)}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary">
            {formatCurrency(currentCtx.team.monthlySpendUsd, 2)}{' '}
            <span className="text-xs font-normal text-ink-muted">
              / {formatCurrency(currentCtx.team.effectiveLimitUsd, 0)}
            </span>
          </p>
          <div className="mt-2.5">
            <BudgetBar
              utilizationPct={currentCtx.team.utilizationPct}
              status={currentCtx.team.status}
              compact
            />
          </div>
        </div>

        <div className="p-4">
          <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
            <span>BU Pool ({currentCtx.bu.name})</span>
            <span className="font-mono-tabular text-ink-secondary">
              {formatPercent(currentCtx.bu.utilizationPct)}
            </span>
          </div>
          <p className="mt-1.5 font-mono-tabular text-lg font-semibold text-ink-primary">
            {formatCurrency(currentCtx.bu.monthlySpendUsd, 2)}{' '}
            <span className="text-xs font-normal text-ink-muted">
              / {formatCurrency(currentCtx.bu.effectiveLimitUsd, 0)}
            </span>
          </p>
          <div className="mt-2.5">
            <BudgetBar
              utilizationPct={currentCtx.bu.utilizationPct}
              status={currentCtx.bu.status}
              compact
            />
          </div>
        </div>
      </section>

      {/* Personal Token & Pricing Breakdown (MTD) */}
      {(() => {
        const s = myUsage?.summary;
        const totalTokens = s?.totalTokens ?? 0;
        const totalUsd = s?.totalUsd ?? 0;
        const denom = totalUsd > 0 ? totalUsd : totalTokens > 0 ? totalTokens : 1;
        const pct = (usdVal: number, tokVal: number) =>
          totalUsd > 0
            ? (usdVal / denom) * 100
            : totalTokens > 0
              ? (tokVal / denom) * 100
              : 0;
        const uncachedPct = pct(s?.inputCostUsd ?? 0, s?.uncachedInputTokens ?? 0);
        const cachedPct = pct(s?.cachedInputCostUsd ?? 0, s?.cachedInputTokens ?? 0);
        const outputPct = pct(s?.outputCostUsd ?? 0, s?.outputTokens ?? 0);
        const thinkingPct = pct(s?.thinkingCostUsd ?? 0, s?.thinkingTokens ?? 0);
        const tpmLimit = myUsage?.scope.tpmLimit ?? currentCtx.user.policy?.tpmLimit ?? null;
        const rpmLimit = myUsage?.scope.rpmLimit ?? currentCtx.user.policy?.rpmLimit ?? null;
        const maxParallel =
          myUsage?.scope.maxParallelRequests ??
          currentCtx.user.policy?.maxParallelRequests ??
          null;
        const hasVelocityLimits =
          tpmLimit !== null || rpmLimit !== null || maxParallel !== null;

        return (
          <section
            aria-label="Personal token and pricing breakdown"
            data-testid="portal-token-breakdown"
            className="ledger-surface space-y-3 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-[13px] font-semibold text-ink-primary">
                  My Token &amp; Pricing Breakdown (MTD)
                </h2>
                <p className="text-[11.5px] text-ink-muted">
                  Exact token metering separated into uncached prompt, prompt cache reads, visible
                  completion, and reasoning tokens.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono-tabular">
                <StatusTag
                  label={`${formatTokens(totalTokens)} tok · ${s?.requestCount ?? 0} req`}
                  tone="neutral"
                  mono
                />
                {(s?.cacheSavingsUsd ?? 0) > 0 ? (
                  <StatusTag
                    label={`Cache saved ${formatCurrency(s?.cacheSavingsUsd ?? 0, 2)}`}
                    tone="healthy"
                    mono
                  />
                ) : null}
                {hasVelocityLimits ? (
                  <StatusTag
                    label={[
                      tpmLimit !== null ? `${formatTokens(tpmLimit)} TPM` : null,
                      rpmLimit !== null ? `${rpmLimit} RPM` : null,
                      maxParallel !== null ? `${maxParallel} parallel` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    tone="cobalt"
                    mono
                  />
                ) : null}
              </div>
            </div>

            {/* Pocket Studio 4-segment hatched blue-ramp bar */}
            <div className="flex h-5 w-full gap-1">
              {totalTokens === 0 ? (
                <div className="h-full w-full rounded-md bg-well" />
              ) : (
                <>
                  {uncachedPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, uncachedPct) }}
                      className="h-full rounded-md bg-blue-5 hatch"
                      title={`Uncached Input: ${formatCurrency(s?.inputCostUsd ?? 0, 4)}`}
                    />
                  ) : null}
                  {outputPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, outputPct) }}
                      className="h-full rounded-md bg-blue-4 hatch"
                      title={`Output: ${formatCurrency(s?.outputCostUsd ?? 0, 4)}`}
                    />
                  ) : null}
                  {thinkingPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, thinkingPct) }}
                      className="h-full rounded-md bg-blue-3 hatch"
                      title={`Thinking: ${formatCurrency(s?.thinkingCostUsd ?? 0, 4)}`}
                    />
                  ) : null}
                  {cachedPct > 0 ? (
                    <div
                      style={{ flexGrow: Math.max(2, cachedPct) }}
                      className="h-full rounded-md bg-blue-2 hatch"
                      title={`Cached Input: ${formatCurrency(s?.cachedInputCostUsd ?? 0, 4)}`}
                    />
                  ) : null}
                </>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <div className="rounded-lg border border-line bg-paper p-3">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-mid">
                  <span className="size-2.5 rounded-[3px] bg-blue-5" />
                  <span>Uncached Input</span>
                </div>
                <p className="mt-1 font-mono-tabular text-sm font-semibold text-ink">
                  {formatCurrency(s?.inputCostUsd ?? 0, 4)}
                </p>
                <p className="font-mono-tabular text-[11px] text-muted">
                  {formatTokens(s?.uncachedInputTokens ?? 0)} tokens
                </p>
              </div>

              <div className="rounded-lg border border-line bg-paper p-3">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-mid">
                  <span className="size-2.5 rounded-[3px] bg-blue-4" />
                  <span>Output</span>
                </div>
                <p className="mt-1 font-mono-tabular text-sm font-semibold text-ink">
                  {formatCurrency(s?.outputCostUsd ?? 0, 4)}
                </p>
                <p className="font-mono-tabular text-[11px] text-muted">
                  {formatTokens(s?.outputTokens ?? 0)} tokens
                </p>
              </div>

              <div className="rounded-lg border border-line bg-paper p-3">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-mid">
                  <span className="size-2.5 rounded-[3px] bg-blue-3" />
                  <span>Thinking / Reasoning</span>
                </div>
                <p className="mt-1 font-mono-tabular text-sm font-semibold text-ink">
                  {formatCurrency(s?.thinkingCostUsd ?? 0, 4)}
                </p>
                <p className="font-mono-tabular text-[11px] text-muted">
                  {formatTokens(s?.thinkingTokens ?? 0)} tokens
                </p>
              </div>

              <div className="rounded-lg border border-line bg-paper p-3">
                <div className="flex items-center justify-between gap-1 text-[11.5px] font-medium text-mid">
                  <span className="flex items-center gap-1.5">
                    <span className="size-2.5 rounded-[3px] bg-blue-2" />
                    <span>Cached Input</span>
                  </span>
                  <span className="rounded bg-positive-soft px-1 py-0.5 font-mono-tabular text-[10px] font-semibold text-positive">
                    {formatPercent(s?.cacheHitRatePct ?? 0)} hit
                  </span>
                </div>
                <p className="mt-1 font-mono-tabular text-sm font-semibold text-ink">
                  {formatCurrency(s?.cachedInputCostUsd ?? 0, 4)}
                </p>
                <p className="font-mono-tabular text-[11px] text-muted">
                  {formatTokens(s?.cachedInputTokens ?? 0)} tok · saved{' '}
                  {formatCurrency(s?.cacheSavingsUsd ?? 0, 3)}
                </p>
              </div>
            </div>
          </section>
        );
      })()}

      {/* Personal Spend Pace, Allowed Models & Deterministic Cost Coaching */}
      {portalMe?.coaching ? (
        <section
          aria-label="Personal spend pace and cost coaching"
          data-testid="portal-cost-coaching"
          className="ledger-surface space-y-4 p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-ink">
                <TrendingUp className="size-4 text-plot" strokeWidth={1.75} />
                My Spend Pace &amp; Cost Coaching
              </h2>
              <p className="mt-0.5 text-[12px] text-muted">
                14-day burn trajectory, effective allowed models, and quota-stretching tips based on
                your live telemetry.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 font-mono-tabular text-[12px]">
              <span className="rounded-md bg-well px-2 py-0.5 text-ink">
                Est. EOM <strong>{formatCurrency(portalMe.coaching.projectedEomUsd, 2)}</strong>
              </span>
              {portalMe.coaching.projectedCrossingDate ? (
                <span className="rounded-md bg-status-alert-bg px-2 py-0.5 font-semibold text-status-alert">
                  {portalMe.coaching.projectedCrossingKind === 'hard_stop'
                    ? `100% cap projected ${portalMe.coaching.projectedCrossingDate}`
                    : `90% downgrade projected ${portalMe.coaching.projectedCrossingDate}`}
                </span>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* 14-day Personal Burn Sparkline */}
            <div className="rounded-xl border border-line bg-paper p-4 lg:col-span-5">
              <div className="flex items-center justify-between text-[11.5px] text-mid">
                <span className="font-medium text-ink">14-day daily spend</span>
                <span className="font-mono-tabular text-muted">
                  Cache {formatPercent(portalMe.coaching.personalCacheHitRatePct)}
                  {portalMe.coaching.teamAvgCacheHitPct !== null
                    ? ` (Team ${formatPercent(portalMe.coaching.teamAvgCacheHitPct)})`
                    : ''}
                </span>
              </div>
              {(() => {
                const bars = portalMe.coaching.dailyBurn14d;
                const maxUsd = Math.max(0.01, ...bars.map((b) => b.spendUsd));
                return (
                  <div className="mt-3 flex h-16 items-end gap-1">
                    {bars.map((b) => {
                      const pct =
                        b.spendUsd > 0 ? Math.max(8, Math.round((b.spendUsd / maxUsd) * 100)) : 4;
                      return (
                        <div
                          key={b.date}
                          title={`${b.date}: ${formatCurrency(b.spendUsd, 3)} (${b.requests} req)`}
                          className="flex h-full flex-1 items-end rounded-sm bg-well/60"
                        >
                          <span
                            style={{ height: `${pct}%` }}
                            className={`w-full rounded-sm ${b.spendUsd > 0 ? 'bg-blue-4' : 'bg-line'}`}
                          />
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
              <div className="mt-1.5 flex justify-between font-mono-tabular text-[10.5px] text-muted">
                <span>{portalMe.coaching.dailyBurn14d[0]?.date.slice(5) ?? ''}</span>
                <span>Today</span>
              </div>
            </div>

            {/* Top Cost-Driving Models + Effective Allowed Models */}
            <div className="space-y-3 rounded-xl border border-line bg-paper p-4 lg:col-span-7">
              <div>
                <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                  My top cost-driving models (MTD)
                </h3>
                {portalMe.coaching.topModels.length === 0 ? (
                  <p className="mt-1.5 text-[12px] text-muted">
                    No personal inference requests recorded this billing cycle yet.
                  </p>
                ) : (
                  <ul className="mt-2 space-y-1.5 text-[12px]">
                    {portalMe.coaching.topModels.map((m) => (
                      <li key={m.modelId} className="flex items-center justify-between gap-2">
                        <span className="font-medium text-ink">{m.displayName}</span>
                        <span className="font-mono-tabular text-mid">
                          <strong className="text-ink">{formatCurrency(m.spendUsd, 3)}</strong> (
                          {m.spendSharePct.toFixed(0)}% spend · {m.requestSharePct.toFixed(0)}% reqs)
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {portalMe.effectiveAllowedModels && portalMe.effectiveAllowedModels.length > 0 ? (
                <div className="border-t border-line pt-2.5">
                  <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                    Effective allowed models ({portalMe.effectiveAllowedModels.length})
                  </h3>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {portalMe.effectiveAllowedModels.map((m) => (
                      <span
                        key={m.modelId}
                        className="rounded-md border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] text-ink"
                      >
                        {m.modelId}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {portalMe.coaching.topTools && portalMe.coaching.topTools.length > 0 ? (
                <div className="border-t border-line pt-2.5">
                  <h3 className="text-[11.5px] font-semibold tracking-wide text-muted uppercase">
                    My top tools used (30D)
                  </h3>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {portalMe.coaching.topTools.map((t) => (
                      <span
                        key={t.toolName}
                        className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2 py-0.5 font-mono-tabular text-[11px] text-ink"
                      >
                        <span>{t.toolName}</span>
                        <span className="text-muted">{t.invocations}×</span>
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {portalMe.coaching.tips.length > 0 ? (
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              {portalMe.coaching.tips.map((tip) => (
                <div
                  key={tip.id}
                  className={`rounded-lg border px-3.5 py-2.5 text-[12px] ${
                    tip.severity === 'warning'
                      ? 'border-status-alert-border bg-status-alert-bg/45 text-ink'
                      : 'border-line bg-paper text-ink'
                  }`}
                >
                  <p className="flex items-center gap-1.5 font-semibold text-ink">
                    {tip.severity === 'warning' ? (
                      <AlertTriangle className="size-3.5 shrink-0 text-status-alert" />
                    ) : null}
                    <span>{tip.title}</span>
                  </p>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-mid">{tip.detail}</p>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Governed Pay-As-You-Go & Zero-Sign-In Guidance Banner */}
      <section
        data-testid="portal-payg-guidance"
        className="ledger-surface flex flex-wrap items-start justify-between gap-3 border-accent-border bg-accent-subtle/65 p-4 text-xs"
      >
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-plot" strokeWidth={1.75} />
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-ink-primary">
                Governed Vertex AI Pay-As-You-Go — Skip Antigravity&apos;s Google Cloud / WIF Sign-In Screen
              </span>
              <StatusTag label="PAY-AS-YOU-GO · NO SEAT LICENSE" tone="cobalt" mono />
            </div>
            <p className="leading-relaxed text-ink-secondary">
              Your corporate SSO login here already authenticates you for Pay-As-You-Go Vertex AI
              models with real-time budget guardrails and Model Armor SDP. After configuring{' '}
              <code className="font-mono-tabular text-ink-primary">~/.gemini/config/config.json</code>{' '}
              (Phase 1) or MDM <code className="font-mono-tabular text-ink-primary">admin_settings.json</code>{' '}
              (Phase 2), launch Antigravity App, VS Code, or{' '}
              <code className="font-mono-tabular text-ink-primary">agy</code> directly —{' '}
              <strong className="font-semibold text-ink-primary">
                do NOT click &ldquo;Continue with Google Cloud&rdquo;, &ldquo;Use Advanced SSO / WIF
                Config&rdquo;, or &ldquo;Select Billing Model&rdquo;
              </strong>{' '}
              (doing so bypasses the gateway).
            </p>
          </div>
        </div>
      </section>

      {/* Primary Workstation Access + My Top-Up Requests */}
      <div className="space-y-6">
        {/* WORKSTATION ACCESS: Managed mTLS (Enterprise Production) or Legacy Phase 1 Static Key (Hidden for Citizen Profile or when closed) */}
        {!isGovCitizenProfile ? (
        <section className="ledger-surface space-y-4 p-5" data-testid="portal-phase1">
          {allowPhase1KeyMinting ? (
            <>
              <div className="flex items-start justify-between gap-3 border-b border-border pb-3">
                <div>
                  <div className="flex items-center gap-2">
                    <KeyRound className="h-4 w-4 text-accent" />
                    <h2 className="text-[14.5px] font-semibold text-ink-primary">
                      Phase 1: Personal Virtual Key (Testing / POC Only)
                    </h2>
                  </div>
                  <p className="mt-0.5 text-xs text-ink-secondary">
                    Temporary expiring key for pilot evaluation. For full production rollout, IT
                    provisions corporate mTLS workstation certificates and closes Phase 1.
                  </p>
                </div>
                <StatusTag label="TESTING / POC ONLY" tone="alert" mono />
              </div>

          <form
            onSubmit={handleGeneratePhase1Key}
            className="grid grid-cols-1 items-end gap-3 sm:grid-cols-12"
          >
            <div className="sm:col-span-6">
              <label htmlFor="portal-key-alias" className="ledger-label">
                Workstation / Key Alias
              </label>
              <input
                id="portal-key-alias"
                data-testid="portal-key-alias"
                type="text"
                required
                value={keyAlias}
                onChange={(e) => setKeyAlias(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
            </div>
            <div className="sm:col-span-3">
              <label htmlFor="portal-key-ttl" className="ledger-label">
                Expiry TTL
              </label>
              <select
                id="portal-key-ttl"
                value={durationDays}
                onChange={(e) => setDurationDays(e.target.value)}
                className="ledger-input font-mono-tabular"
              >
                <option value="7">7 days</option>
                <option value="14">14 days</option>
                <option value="30">30 days</option>
                <option value="60">60 days</option>
                <option value="90">90 days</option>
              </select>
            </div>
            <div className="sm:col-span-3">
              <button
                type="submit"
                id="btn-generate-personal-key"
                data-testid="btn-generate-personal-key"
                disabled={issuingKey || currentCtx.user.userStatus !== 'active'}
                className="ledger-btn-primary h-9 w-full text-xs"
              >
                {issuingKey ? 'Minting…' : 'Generate Key'}
              </button>
            </div>
          </form>

          {issuedResult ? (
            <div
              data-testid="portal-issued-key-box"
              className="rounded-lg border border-status-healthy-border bg-status-healthy-bg/65 p-3.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-status-healthy">
                  New Virtual Key Issued (Copy Now — Displayed Once)
                </span>
                <span className="font-mono-tabular text-[11px] text-ink-secondary">
                  Expires {formatDateTime(issuedResult.expiresAt)}
                </span>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <code className="flex-1 truncate rounded border border-border bg-surface px-2.5 py-1.5 font-mono-tabular text-xs font-semibold text-ink-primary">
                  {issuedResult.apiKey}
                </code>
                <button
                  type="button"
                  id="btn-copy-issued-key"
                  onClick={() => {
                    void navigator.clipboard.writeText(issuedResult.apiKey);
                    setCopiedKey(true);
                    window.setTimeout(() => setCopiedKey(false), 1800);
                  }}
                  className="ledger-btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
                >
                  {copiedKey ? (
                    <Check className="h-3.5 w-3.5 text-status-healthy" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copiedKey ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          ) : null}

          {/* One-Click Antigravity Setup Commands */}
          <div className="overflow-hidden rounded-lg border border-border">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle px-3.5 py-2">
              <div className="inline-flex rounded-md border border-border bg-canvas p-0.5">
                {(['unix', 'windows', 'jetbrains'] as SetupOsTab[]).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    id={`portal-setup-${tab}`}
                    onClick={() => setSetupOs(tab)}
                    className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      setupOs === tab
                        ? 'bg-surface text-ink-primary shadow-xs'
                        : 'text-ink-secondary hover:text-ink-primary'
                    }`}
                  >
                    {setupCommands[tab].label}
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  id="btn-download-user-config-json"
                  data-testid="btn-download-user-config-json"
                  onClick={handleDownloadUserConfigJson}
                  className="ledger-btn-secondary px-2 py-1 text-[11px]"
                >
                  <Download className="h-3 w-3" />
                  Download User config.json
                </button>
                <button
                  type="button"
                  id="btn-download-mdm-json"
                  data-testid="btn-download-mdm-json"
                  disabled={downloadingMdm}
                  onClick={() => void handleDownloadMdmConfig('phase1')}
                  className="ledger-btn-secondary px-2 py-1 text-[11px]"
                >
                  <Download className="h-3 w-3" />
                  {downloadingMdm ? 'Downloading…' : 'MDM admin_settings.json'}
                </button>
                <button
                  type="button"
                  id="btn-copy-setup-cmd"
                  onClick={() => {
                    void navigator.clipboard.writeText(setupCommands[setupOs].code);
                    setCopiedCmd(true);
                    window.setTimeout(() => setCopiedCmd(false), 1800);
                  }}
                  className="ledger-btn-secondary px-2 py-1 text-[11px]"
                >
                  {copiedCmd ? (
                    <Check className="h-3 w-3 text-status-healthy" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {copiedCmd ? 'Copied' : 'Copy Command'}
                </button>
              </div>
            </div>
            <div className="bg-paper p-3.5">
              <p className="mb-2 text-[11.5px] text-ink-secondary">{setupCommands[setupOs].note}</p>
              <pre className="overflow-x-auto font-mono-tabular text-[11.5px] leading-relaxed text-ink-primary">
                {setupCommands[setupOs].code}
              </pre>
            </div>
          </div>

          {/* Personal Issued Keys List */}
          <div>
            <p className="mb-2 text-xs font-semibold text-ink-secondary">
              Your Issued Keys ({userKeys.length})
            </p>
            {userKeys.length === 0 ? (
              <p className="rounded-lg border border-border bg-surface-subtle/40 px-3.5 py-3 text-xs text-ink-muted">
                No keys issued yet for {currentCtx.user.displayName}.
              </p>
            ) : (
              <div className="divide-y divide-border rounded-lg border border-border text-xs">
                {userKeys.slice(0, 5).map((k) => (
                  <div
                    key={k.keyId}
                    className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-mono-tabular font-semibold text-ink-primary">
                        {k.keyPrefix}…
                      </span>
                      <span className="text-ink-secondary">{k.keyAlias}</span>
                      <StatusTag
                        label={k.authPhase === 'phase2_broker' ? '4h Ephemeral' : 'Phase 1'}
                        tone={k.authPhase === 'phase2_broker' ? 'cobalt' : 'neutral'}
                        mono
                      />
                    </div>
                    <div className="flex items-center gap-2 font-mono-tabular text-[11px] text-ink-muted">
                      {k.revokedAt ? (
                        <StatusTag label="REVOKED" tone="blocked" mono />
                      ) : (
                        <>
                          <span>Expires {formatDateTime(k.expiresAt)}</span>
                          <button
                            type="button"
                            id={`portal-revoke-key-${k.keyId}`}
                            onClick={() => void handleRevokeSingleKey(k.keyId)}
                            className="rounded border border-status-blocked-border bg-status-blocked-bg/70 px-1.5 py-0.5 text-[10.5px] font-medium text-status-blocked hover:bg-status-blocked-bg"
                          >
                            Revoke
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
            </>
          ) : (
            <div data-testid="portal-mtls-managed-card" className="space-y-4">
              <div className="flex items-start justify-between gap-3 border-b border-border pb-3">
                <div>
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-status-healthy" />
                    <h2 className="text-[14.5px] font-semibold text-ink-primary">
                      Managed by Corporate Workstation Certificate (mTLS)
                    </h2>
                  </div>
                  <p className="mt-0.5 text-xs text-ink-secondary">
                    Phase 1 static personal API keys are closed by organization security policy.
                    Your workstation authenticates automatically using your IT-managed certificate.
                  </p>
                </div>
                <StatusTag label="MTLS PRODUCTION" tone="healthy" mono />
              </div>

              <div className="rounded-lg border border-blue-2 bg-blue-1/35 p-4 text-xs leading-relaxed text-ink-secondary">
                <p className="font-semibold text-ink-primary">
                  Zero API keys · Zero sign-in required
                </p>
                <p className="mt-1">
                  Open Antigravity App, VS Code, or run{' '}
                  <code className="font-mono-tabular text-ink-primary">agy models</code> directly.
                  Your device certificate proves your identity ({currentCtx.user.email}) to the
                  Gateway and enforces your personal, team, BU, and org budgets automatically.
                </p>
              </div>

              <div className="overflow-hidden rounded-lg border border-border">
                <div className="flex items-center justify-between border-b border-border bg-surface-subtle px-3.5 py-2 text-xs">
                  <span className="font-medium text-ink-primary">Verify Workstation Connection</span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(
                        'agy models && agy --model gemini-4-hydrogen -p "Reply OK"',
                      );
                      setCopiedCmd(true);
                      window.setTimeout(() => setCopiedCmd(false), 1800);
                    }}
                    className="ledger-btn-secondary px-2 py-1 text-[11px]"
                  >
                    {copiedCmd ? (
                      <Check className="h-3 w-3 text-status-healthy" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    {copiedCmd ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <pre className="overflow-x-auto bg-paper p-3.5 font-mono-tabular text-[11.5px] text-ink-primary">
{`agy models
agy --model gemini-4-hydrogen -p "Reply OK"`}
                </pre>
              </div>

              {userKeys.length > 0 ? (
                <div>
                  <p className="mb-2 text-xs font-semibold text-ink-secondary">
                    Historical / Previous Keys ({userKeys.length})
                  </p>
                  <div className="divide-y divide-border rounded-lg border border-border text-xs">
                    {userKeys.slice(0, 5).map((k) => (
                      <div
                        key={k.keyId}
                        className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2"
                      >
                        <div className="flex items-center gap-2">
                          <span className="font-mono-tabular font-semibold text-ink-primary">
                            {k.keyPrefix}…
                          </span>
                          <span className="text-ink-secondary">{k.keyAlias}</span>
                        </div>
                        <StatusTag
                          label={k.revokedAt ? 'REVOKED' : 'BLOCKED BY POLICY'}
                          tone="blocked"
                          mono
                        />
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </section>
        ) : null}

        {/* My Top-Up Requests History */}
        <section className="ledger-surface overflow-hidden" data-testid="portal-topups-history">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
            <div>
              <h2 className="text-[14.5px] font-semibold text-ink-primary">
                My Top-Up Requests ({(portalMe?.recentTopups ?? []).length})
              </h2>
              <p className="text-xs text-ink-secondary">
                Track approval status, temporary headroom expiry, and manager notes.
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                setTopUpTarget({
                  mode: 'request',
                  scopeType: 'user',
                  scopeId: currentCtx.user.userId,
                  scopeName: currentCtx.user.displayName,
                })
              }
              className="ledger-btn-secondary text-xs"
            >
              <PlusCircle className="h-3.5 w-3.5" />
              Request Top-Up
            </button>
          </div>
          {(portalMe?.recentTopups ?? []).length === 0 ? (
            <p className="px-5 py-6 text-center text-xs text-ink-muted">
              No top-up requests submitted yet. If you hit 90% auto-downgrade or 100% hard stop,
              submit a request above for manager approval.
            </p>
          ) : (
            <div className="divide-y divide-border text-xs">
              {(portalMe?.recentTopups ?? []).slice(0, 8).map((req) => (
                <div
                  key={req.requestId}
                  className="flex flex-wrap items-start justify-between gap-3 px-5 py-3"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono-tabular font-semibold text-ink-primary">
                        +{formatCurrency(req.requestedUsd, 2)} · {req.durationDays}d
                      </span>
                      <TopUpStatusTag status={req.status} />
                      <span className="text-[11px] text-ink-muted">{req.scopeName}</span>
                    </div>
                    <p className="text-ink-secondary">{req.justification}</p>
                    {req.decisionNote ? (
                      <p className="text-[11px] text-ink-muted">
                        Manager note: <span className="text-ink-secondary">{req.decisionNote}</span>
                      </p>
                    ) : null}
                  </div>
                  <div className="shrink-0 text-right font-mono-tabular text-[11px] text-ink-muted">
                    <div>Requested {formatDateTime(req.createdAt)}</div>
                    {req.expiresAt ? <div>Expires {formatDateTime(req.expiresAt)}</div> : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* PHASE 2: Collapsible Alternative Local Loopback SSO Token Broker (Enterprise only) */}
        {!isGovCitizenProfile ? (
        <section className="ledger-surface overflow-hidden" data-testid="portal-phase2">
          <button
            type="button"
            id="portal-phase2-toggle"
            aria-expanded={phase2Open}
            onClick={() => setPhase2Open((v) => !v)}
            className="flex w-full items-center justify-between gap-3 px-5 py-3.5 text-left transition-colors hover:bg-surface-hover"
          >
            <div className="flex items-center gap-2.5">
              <Terminal className="h-4 w-4 text-accent" />
              <div>
                <h2 className="text-[14px] font-semibold text-ink-primary">
                  Alternative: Local OIDC Loopback Helper (Advanced)
                </h2>
                <p className="text-[11.5px] text-ink-secondary">
                  Optional <code className="font-mono-tabular">127.0.0.1:8787</code> daemon for
                  4-hour memory-only OIDC key rotation when corporate mTLS certificates are not deployed.
                </p>
              </div>
            </div>
            {phase2Open ? (
              <ChevronDown className="h-4 w-4 shrink-0 text-ink-muted" />
            ) : (
              <ChevronRight className="h-4 w-4 shrink-0 text-ink-muted" />
            )}
          </button>

          {phase2Open ? (
            <div className="space-y-4 border-t border-border p-5">

          <div className="rounded-lg border border-border bg-surface-subtle/50 p-3.5 text-xs leading-relaxed text-ink-secondary">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold text-ink-primary">
                <ShieldCheck className="h-3.5 w-3.5 text-accent" />
                Endpoint: <code className="font-mono-tabular">POST /api/v1/auth/exchange</code>
              </div>
              <StatusTag label="NO GCP WIF POOL NEEDED" tone="healthy" mono />
            </div>
            <p className="mt-1">
              Validates the developer&apos;s Google Workspace, Microsoft Entra ID, or Okta OIDC JWT
              directly against your corporate IdP (no GCP Workforce Identity Federation pool setup
              required) and returns a 4-hour virtual key held only in helper RAM.
            </p>
          </div>

          {isDemoSeed ? (
            <>
              <button
                type="button"
                id="btn-test-phase2-broker"
                data-testid="btn-test-phase2-broker"
                disabled={exchanging || currentCtx.user.userStatus !== 'active'}
                onClick={() => void handleTestPhase2Exchange()}
                className="ledger-btn-primary w-full py-2.5"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${exchanging ? 'animate-spin' : ''}`} />
                {exchanging
                  ? 'Exchanging OIDC Token…'
                  : 'Test Local Loopback Token Broker (Mint 4h Key)'}
              </button>

              {brokerResult ? (
                <div
                  data-testid="portal-broker-result"
                  className="space-y-3 rounded-xl border border-accent-border bg-accent-subtle/60 p-4 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-blue-5">
                      Ephemeral 4-Hour Key Active (Memory-Only)
                    </span>
                    <span className="font-mono-tabular text-[11px] font-semibold text-blue-5">
                      TTL {brokerResult.ttlSeconds.toLocaleString()}s
                    </span>
                  </div>

                  <div className="flex items-center gap-2">
                    <code className="flex-1 truncate rounded border border-border bg-surface px-2.5 py-1.5 font-mono-tabular text-xs font-semibold text-ink-primary">
                      {brokerResult.ephemeralKey}
                    </code>
                    <button
                      type="button"
                      id="btn-copy-broker-key"
                      onClick={() => {
                        void navigator.clipboard.writeText(brokerResult.ephemeralKey);
                        setCopiedBroker(true);
                        window.setTimeout(() => setCopiedBroker(false), 1800);
                      }}
                      className="ledger-btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
                    >
                      {copiedBroker ? (
                        <Check className="h-3.5 w-3.5 text-status-healthy" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copiedBroker ? 'Copied' : 'Copy'}
                    </button>
                  </div>

                  <dl className="grid grid-cols-2 gap-2 border-t border-accent-border/70 pt-2.5 font-mono-tabular text-[11px]">
                    <div>
                      <dt className="text-ink-muted">Resolved Org / BU</dt>
                      <dd className="font-medium text-ink-primary">
                        {brokerResult.hierarchy.orgId} / {brokerResult.hierarchy.buId}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-ink-muted">Resolved Team</dt>
                      <dd className="font-medium text-ink-primary">
                        {brokerResult.hierarchy.teamId}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-ink-muted">Key Prefix</dt>
                      <dd className="font-medium text-ink-primary">{brokerResult.keyPrefix}</dd>
                    </div>
                    <div>
                      <dt className="text-ink-muted">Expires At</dt>
                      <dd className="font-medium text-ink-primary">
                        {formatDateTime(brokerResult.expiresAt)}
                      </dd>
                    </div>
                  </dl>
                </div>
              ) : null}
            </>
          ) : (
            <div
              data-testid="portal-phase2-prod-instructions"
              className="space-y-3 rounded-lg border border-border bg-surface p-3.5 text-xs"
            >
              <p className="font-semibold text-ink-primary">
                Workstation Setup (OIDC Loopback Helper)
              </p>
              <ol className="list-decimal space-y-1.5 pl-4 leading-relaxed text-ink-secondary">
                <li>
                  Install the Phase 2 MDM profile pointing Antigravity to{' '}
                  <code className="font-mono-tabular text-ink-primary">http://127.0.0.1:8787</code>.
                </li>
                <li>
                  Run <code className="font-mono-tabular text-ink-primary">agy_auth_helper.py</code>{' '}
                  locally so it presents your live OIDC identity token to{' '}
                  <code className="font-mono-tabular text-ink-primary">/api/v1/auth/exchange</code>.
                </li>
                <li>
                  The helper rotates 4-hour virtual keys automatically in memory with zero secrets
                  stored on disk.
                </li>
              </ol>
              <button
                type="button"
                id="btn-download-phase2-mdm"
                disabled={downloadingPhase2Mdm}
                onClick={() => void handleDownloadMdmConfig('phase2')}
                className="ledger-btn-secondary w-full py-1.5 text-xs"
              >
                <Download className="h-3.5 w-3.5" />
                {downloadingPhase2Mdm
                  ? 'Downloading…'
                  : 'Download Phase 2 admin_settings.json (127.0.0.1:8787)'}
              </button>
            </div>
          )}

          {/* Local Helper Launch Snippet */}
          <div className="rounded-lg border border-line bg-paper p-3.5">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <p className="text-[11px] font-semibold tracking-wider text-ink-muted uppercase">
                Run Local Loopback Helper (127.0.0.1:8787)
              </p>
              <button
                type="button"
                id="btn-copy-phase2-helper"
                onClick={() => {
                  void navigator.clipboard.writeText(phase2LaunchCommand);
                  setCopiedHelperCmd(true);
                  window.setTimeout(() => setCopiedHelperCmd(false), 1800);
                }}
                className="ledger-btn-secondary px-2 py-0.5 text-[11px]"
              >
                {copiedHelperCmd ? (
                  <Check className="h-3 w-3 text-status-healthy" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copiedHelperCmd ? 'Copied' : 'Copy'}
              </button>
            </div>
            <pre className="overflow-x-auto font-mono-tabular text-[11px] leading-relaxed text-ink-primary">
              {phase2LaunchCommand}
            </pre>
          </div>
            </div>
          ) : null}
        </section>
        ) : null}
      </div>

      <TopUpDrawer
        target={topUpTarget}
        onClose={() => setTopUpTarget(null)}
        onCompleted={() => void loadHierarchy(true)}
      />
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  countOf,
  type AuthPostureReadinessResponse,
  type IdpConfig,
  type IdpGroupMapping,
  type IdpLiveTestResponse,
  type IdpSourceConfig,
  type IdpStatusSummary,
  type PartnerFederationConfig,
} from '@agy/shared';
import { ArrowRight, CircleAlert, CircleCheck, Globe, Trash2, TriangleAlert, UserCheck, X } from 'lucide-react';
import {
  deleteIdpSource,
  getAuthPostureReadiness,
  getIdpConfig,
  getIdpMappings,
  getIdpSources,
  getIdpStatus,
  getPartnerConfigs,
  rotateIdpSourceScimToken,
  runIdpSync,
  syncIdpSource,
  testIdpConnection,
  updateIdpSource,
} from '../../api/client';
import { Link } from '../../router';
import { canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { IdpSetupWizard } from '../identity/IdpSetupWizard';
import { PartnerFederationTab } from '../identity/PartnerFederationTab';
import { Card, Grid } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { LoadError, Skeleton } from '../ui/Page';
import { AccessSourceDrawer, SCIM_UNREACHABLE_TEXT } from './AccessSourceDrawer';
import { AuthPostureCard } from './AuthPostureCard';
import { GroupRulesCard } from './GroupRulesCard';
import { SignInPath } from './SignInPath';
import { SourcesCard } from './SourcesCard';
import { SyncPreviewDrawer } from './SyncPreviewDrawer';
import { SyncRulesCard } from './SyncRulesCard';
import { FoldCard, Notice } from './controls';
import {
  consumeSsoTestResultFromBrowser,
  isLocalProvider,
  sortSources,
  type BusinessUnitOption,
  type DetailedIdpSyncResult,
  type SsoTestBannerResult,
  type TeamFlatOption,
} from './signInData';
import { useAccessSummary } from './useAccessSummary';

const TEST_RESULT: Record<string, string> = { passed: 'passed', warning: 'passed with warnings', failed: 'failed' };

export function AccessSignInView({
  connectWizardRequestNonce,
  ssoTestBanner: externalSsoBanner,
  onDismissSsoTestBanner,
}: {
  connectWizardRequestNonce: number;
  ssoTestBanner?: SsoTestBannerResult | null;
  onDismissSsoTestBanner?: () => void;
}) {
  const { access, can, capabilities, tree, refresh: refreshSession, localAuthEnabled } = useSession();
  const { pushToast } = useToast();
  const summary = useAccessSummary();

  const canManageIdentity = can.canManageIdentityAndSync;
  const scimBaseUrl = capabilities.scimBaseUrl ?? null;
  const canAddSaml = capabilities.iapProtected !== true;
  const allowBootstrapRecovery = Boolean(capabilities.allowBootstrapRecovery);

  const [status, setStatus] = useState<IdpStatusSummary | null>(null);
  const [readiness, setReadiness] = useState<AuthPostureReadinessResponse | null>(null);
  const [readinessError, setReadinessError] = useState<string | null>(null);
  const [sources, setSources] = useState<IdpSourceConfig[]>([]);
  const [config, setConfig] = useState<IdpConfig | null>(null);
  const [mappings, setMappings] = useState<IdpGroupMapping[]>([]);
  const [partners, setPartners] = useState<PartnerFederationConfig[]>([]);
  const [error, setError] = useState<string | null>(null);

  const [localSsoBanner, setLocalSsoBanner] = useState<SsoTestBannerResult | null>(() =>
    externalSsoBanner === undefined ? consumeSsoTestResultFromBrowser() : null,
  );
  const activeSsoBanner = externalSsoBanner !== undefined ? externalSsoBanner : localSsoBanner;
  const dismissSsoBanner = () => {
    if (onDismissSsoTestBanner) onDismissSsoTestBanner();
    else setLocalSsoBanner(null);
  };

  const [testingSourceId, setTestingSourceId] = useState<string | null>(null);
  const [syncingSourceId, setSyncingSourceId] = useState<string | null>(null);
  const [scimBusySourceId, setScimBusySourceId] = useState<string | null>(null);
  const [revealedScimTokens, setRevealedScimTokens] = useState<Record<string, string>>({});
  const [inlineTestResult, setInlineTestResult] = useState<{
    sourceId: string;
    result: IdpLiveTestResponse;
  } | null>(null);
  const [lastSyncResult, setLastSyncResult] = useState<DetailedIdpSyncResult | null>(null);
  const [dryRunDrawerOpen, setDryRunDrawerOpen] = useState(false);

  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardMode, setWizardMode] = useState<'add' | 'edit'>('add');
  const [wizardSource, setWizardSource] = useState<IdpSourceConfig | null>(null);
  const [wizardInitialStep, setWizardInitialStep] = useState<1 | 2 | 3 | 4 | undefined>(undefined);
  const lastWizardNonceRef = useRef(0);

  const [sourceDrawerOpen, setSourceDrawerOpen] = useState(false);
  const [editingSource, setEditingSource] = useState<IdpSourceConfig | null>(null);
  const [sourceToRemove, setSourceToRemove] = useState<IdpSourceConfig | null>(null);
  const [removingSource, setRemovingSource] = useState(false);

  const [partnersOpen, setPartnersOpen] = useState(false);

  const loadData = useCallback(async () => {
    setError(null);
    setReadinessError(null);
    try {
      const [statusRes, sourcesRes, cfg, maps, partnerList, readinessOutcome] = await Promise.all([
        getIdpStatus(),
        getIdpSources(),
        getIdpConfig(),
        getIdpMappings(),
        getPartnerConfigs().catch(() => []),
        getAuthPostureReadiness()
          .then((data) => ({ ok: true as const, data }))
          .catch((err) => ({
            ok: false as const,
            message: err instanceof Error ? err.message : 'Unable to load readiness.',
          })),
      ]);
      setStatus(statusRes);
      setSources(sourcesRes);
      setConfig(cfg);
      setMappings(maps);
      setPartners(partnerList);
      if (readinessOutcome.ok) {
        setReadiness(readinessOutcome.data);
      } else {
        setReadiness(null);
        setReadinessError(readinessOutcome.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load sign-in settings.');
    }
  }, []);

  /** Reloads all Identity & Access datasets AND refreshes global session capabilities/authMethods. */
  const refreshAll = useCallback(async () => {
    await Promise.all([loadData(), refreshSession()]);
  }, [loadData, refreshSession]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // After a real interactive SSO test succeeds, ensure global session posture/authMethods reflect it.
  const ssoRefreshedRef = useRef(false);
  useEffect(() => {
    if (activeSsoBanner?.status === 'pass' && !ssoRefreshedRef.current) {
      ssoRefreshedRef.current = true;
      void refreshSession();
    }
  }, [activeSsoBanner, refreshSession]);

  const primaryOrg = tree?.organizations?.[0] ?? null;
  const businessUnits: BusinessUnitOption[] = useMemo(
    () =>
      (primaryOrg?.businessUnits ?? []).map((b) => ({
        buId: b.buId,
        orgId: primaryOrg?.orgId ?? b.orgId,
        name: b.name,
        teams: b.teams,
      })),
    [primaryOrg],
  );

  const allTeamsFlat: TeamFlatOption[] = useMemo(() => {
    const out: TeamFlatOption[] = [];
    for (const bu of businessUnits) {
      for (const team of bu.teams) {
        if (team.active) {
          out.push({
            teamId: team.teamId,
            name: team.name,
            buId: bu.buId,
            buName: bu.name,
            userCount: team.userCount ?? 0,
          });
        }
      }
    }
    return out;
  }, [businessUnits]);

  const sortedSources = useMemo(() => sortSources(sources), [sources]);
  const primarySource = sortedSources[0] ?? null;
  const statusBySourceId = useMemo(() => new Map((status?.sources ?? []).map((item) => [item.sourceId, item])), [status?.sources]);

  function openConnectWizard() {
    const firstExternal = sortedSources.find((s) => !isLocalProvider(s.provider)) ?? null;
    const firstStatus = firstExternal ? statusBySourceId.get(firstExternal.sourceId) : undefined;
    // Only resume an unfinished external source; on Day-0 standalone_local, add a new corporate IdP.
    const unfinished =
      firstExternal &&
      (status?.overallStatus === 'not_configured' || firstStatus?.overallStatus === 'not_configured')
        ? firstExternal
        : null;
    setWizardMode(unfinished ? 'edit' : 'add');
    setWizardSource(unfinished);
    setWizardInitialStep(1);
    setWizardOpen(true);
  }

  // The button in the page bar asks for the wizard by counting up.
  const openRef = useRef(openConnectWizard);
  openRef.current = openConnectWizard;
  useEffect(() => {
    if (connectWizardRequestNonce > lastWizardNonceRef.current && canManageIdentity && status) {
      lastWizardNonceRef.current = connectWizardRequestNonce;
      openRef.current();
    }
  }, [connectWizardRequestNonce, canManageIdentity, status]);

  async function handleRunLiveTest(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    setTestingSourceId(source.sourceId);
    try {
      const res = await testIdpConnection({
        sourceId: source.sourceId,
        persistStatus: true,
      });
      setInlineTestResult({ sourceId: source.sourceId, result: res });
      pushToast({
        variant:
          res.overallStatus === 'passed'
            ? 'success'
            : res.overallStatus === 'warning'
              ? 'warning'
              : 'error',
        title: `Preflight check for "${source.name}" ${TEST_RESULT[res.overallStatus] ?? res.overallStatus}`,
      });
      await refreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: `Could not run preflight check for "${source.name}"`,
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setTestingSourceId(null);
    }
  }

  async function handleRunSync(dryRun = false, targetSourceId?: string, forceOffboard = false) {
    if (!canManageIdentity) return;
    setSyncingSourceId(targetSourceId ?? 'all');
    try {
      const res = (targetSourceId
        ? await syncIdpSource(targetSourceId, { dryRun, forceOffboard })
        : await runIdpSync({ dryRun, forceOffboard })) as DetailedIdpSyncResult;
      setLastSyncResult(res);
      if (dryRun) {
        setDryRunDrawerOpen(true);
      }
      // A preview opens with its result, so it needs no message.
      if (!dryRun) {
        pushToast({
          variant: res.actionRequired || res.warning || res.offboardSkippedReason ? 'warning' : 'success',
          title: forceOffboard ? 'Directory sync finished (override applied)' : 'Directory sync finished',
          description: `${res.usersCreated} added, ${res.usersUpdated} updated, ${res.usersOffboarded} offboarded.`,
        });
      }
      if (!dryRun) await refreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: dryRun ? 'Sync preview failed' : 'Directory sync failed',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setSyncingSourceId(null);
    }
  }

  async function handleSetPrimary(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    try {
      await updateIdpSource(source.sourceId, { isPrimary: true });
      pushToast({ variant: 'success', title: `"${source.name}" is now the primary source` });
      await refreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not set primary source',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    }
  }

  async function handleConfirmRemoveSource() {
    if (!sourceToRemove || !canManageIdentity) return;
    const src = sourceToRemove;
    setRemovingSource(true);
    try {
      await deleteIdpSource(src.sourceId);
      setSourceToRemove(null);
      if (inlineTestResult?.sourceId === src.sourceId) setInlineTestResult(null);
      pushToast({ variant: 'info', title: `Removed "${src.name}"` });
      await refreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not remove identity provider',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setRemovingSource(false);
    }
  }

  async function handleToggleScim(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    const nextEnabled = !source.scimEnabled;
    setScimBusySourceId(source.sourceId);
    try {
      await updateIdpSource(source.sourceId, { scimEnabled: nextEnabled });
      pushToast({
        variant: 'success',
        title: `SCIM provisioning ${nextEnabled ? 'enabled' : 'disabled'} for ${source.name}`,
        description: !nextEnabled
          ? 'This provider can no longer automatically provision or deprovision users.'
          : scimBaseUrl
            ? 'Generate a bearer token next and configure it in your identity provider.'
            : SCIM_UNREACHABLE_TEXT,
      });
      await refreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not update SCIM provisioning',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setScimBusySourceId(null);
    }
  }

  async function handleRotateScimToken(source: IdpSourceConfig) {
    if (!canManageIdentity) return;
    setScimBusySourceId(source.sourceId);
    try {
      const res = await rotateIdpSourceScimToken(source.sourceId);
      setRevealedScimTokens((prev) => ({ ...prev, [source.sourceId]: res.token }));
      pushToast({
        variant: 'success',
        title: `New token for ${source.name}`,
        description: 'Copy it now. You cannot see it again.',
      });
      await refreshAll();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not create the token',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setScimBusySourceId(null);
    }
  }

  function handleFixInWizard() {
    const failing = status?.sources.find(
      (i) => i.overallStatus === 'not_configured' || i.overallStatus === 'action_required',
    );
    const target = (failing ? sources.find((s) => s.sourceId === failing.sourceId) : null) ?? primarySource;
    if (!target) {
      setWizardMode('add');
      setWizardSource(null);
      setWizardInitialStep(1);
    } else {
      const st = statusBySourceId.get(target.sourceId);
      setWizardMode('edit');
      setWizardSource(target);
      setWizardInitialStep(st?.overallStatus === 'not_configured' ? 2 : 3);
    }
    setWizardOpen(true);
  }

  if (!status) {
    return error ? (
      <LoadError what="Sign-in settings" detail={error} onRetry={() => void loadData()} />
    ) : (
      <div className="space-y-[18px]" aria-busy="true">
        <Skeleton className="h-[220px] w-full rounded-2xl" />
        <Skeleton className="h-[190px] w-full rounded-2xl" />
        <Skeleton className="h-[374px] w-full rounded-2xl" />
      </div>
    );
  }

  const hasExternalSource = sources.some((s) => s.enabled && !isLocalProvider(s.provider)) || !isLocalProvider(status.activeProvider);
  const conflictCount = status.directorySync.identityConflictCount;
  const failing = status.sources.filter((s) => s.overallStatus === 'action_required' || s.overallStatus === 'not_configured');
  const needsAttention = status.overallStatus === 'action_required' || status.overallStatus === 'not_configured';
  const activeRoleMode =
    status.roleManagementMode ?? config?.roleManagementMode ?? primarySource?.roleManagementMode ?? 'platform_managed';
  const teamName = (id: string) => allTeamsFlat.find((t) => t.teamId === id)?.name ?? id;
  const testedBannerSource = activeSsoBanner?.sourceId
    ? sources.find((s) => s.sourceId === activeSsoBanner.sourceId) ?? null
    : null;

  return (
    <div className="space-y-[18px]" data-testid="identity-page">
      {activeSsoBanner ? (
        <Notice
          tone={activeSsoBanner.status === 'pass' ? 'good' : 'bad'}
          icon={activeSsoBanner.status === 'pass' ? CircleCheck : CircleAlert}
          role={activeSsoBanner.status === 'pass' ? 'status' : 'alert'}
          testId="sso-test-return-banner"
          action={
            <button
              type="button"
              aria-label="Dismiss SSO test result"
              data-testid="btn-dismiss-sso-test-banner"
              onClick={dismissSsoBanner}
              className="grid size-8 shrink-0 place-items-center rounded-lg text-mid transition-colors hover:bg-well hover:text-ink"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          }
        >
          {activeSsoBanner.status === 'pass' ? (
            <>
              <strong className="block font-semibold">
                Live SSO sign-in verified
                {testedBannerSource ? ` for ${testedBannerSource.name}` : ''}
              </strong>
              <span className="text-mid">
                {activeSsoBanner.verifiedEmail
                  ? `Verified live organization admin authentication as ${activeSsoBanner.verifiedEmail}. `
                  : 'Verified live organization admin authentication. '}
                Your active session was preserved and this provider is ready for SSO-only cutover.
              </span>
            </>
          ) : (
            <>
              <strong className="block font-semibold">
                Live SSO sign-in test failed
                {testedBannerSource ? ` for ${testedBannerSource.name}` : ''}
              </strong>
              <span className="text-mid">
                {activeSsoBanner.reason
                  ? `Provider reported: ${activeSsoBanner.reason.replace(/_/g, ' ')}. Check your redirect or ACS URL, client secret, or certificate and try again.`
                  : 'The identity provider did not complete verification. Check your configuration and try again.'}
              </span>
            </>
          )}
        </Notice>
      ) : null}

      {needsAttention ? (
        <Notice
          tone="warn"
          icon={TriangleAlert}
          testId="idp-hero-action-strip"
          action={
            failing.length === 0 && conflictCount > 0 ? (
              <Link to={{ page: 'people', params: { status: 'conflict' } }} className="ledger-btn-secondary">
                Review {pluralize(conflictCount, 'conflict')}
              </Link>
            ) : canManageIdentity ? (
              <button type="button" data-testid="btn-hero-fix-wizard" onClick={handleFixInWizard} className="ledger-btn-secondary">
                Open setup wizard
              </button>
            ) : undefined
          }
        >
          {failing.length === 0 && conflictCount > 0 ? (
            `${pluralize(conflictCount, 'identity conflict')}.`
          ) : (
            <>
              <strong className="block font-semibold">
                {failing.length > 0 ? `${failing.map((s) => s.name).join(' and ')} ${failing.length === 1 ? 'needs' : 'need'} attention` : 'Sign-in needs attention'}
              </strong>
              <span className="text-mid">{status.remediation || status.statusDetail}</span>
            </>
          )}
        </Notice>
      ) : null}
      {!canManageIdentity ? (
        <p data-testid="identity-bu-admin-readonly-note" className="text-small text-muted">
          Only organization admins can change sign-in settings.
        </p>
      ) : null}

      <Grid>
        <AuthPostureCard
          readiness={readiness}
          readinessError={readinessError}
          status={status}
          sources={sortedSources}
          activeRoleMode={activeRoleMode}
          allowBootstrapRecovery={allowBootstrapRecovery}
          canManageIdentity={canManageIdentity}
          onConnectIdp={openConnectWizard}
          onRefresh={refreshAll}
        />

        <SignInPath
          status={status}
          sources={sources}
          primarySource={primarySource}
          activeRoleMode={activeRoleMode}
          mappingCount={mappings.length}
          teamCount={allTeamsFlat.length}
          hasExternalSource={hasExternalSource}
          summary={summary}
          syncingId={syncingSourceId}
          canManageIdentity={canManageIdentity}
          onPreview={() => void handleRunSync(true)}
          onSync={() => void handleRunSync(false)}
        />

        <div id="idp-sources-section" data-span="12" data-wide="" className="scroll-mt-20">
          <SourcesCard
            status={status}
            sources={sortedSources}
            canManage={canManageIdentity}
            scimBaseUrl={scimBaseUrl}
            testingId={testingSourceId}
            syncingId={syncingSourceId}
            scimBusyId={scimBusySourceId}
            scimTokens={revealedScimTokens}
            onForgetToken={(id) => setRevealedScimTokens(({ [id]: _gone, ...rest }) => rest)}
            testResult={inlineTestResult}
            onCloseTest={() => setInlineTestResult(null)}
            onConnect={openConnectWizard}
            actions={{
              test: (source) => void handleRunLiveTest(source),
              sync: (source, preview) => void handleRunSync(preview, source.sourceId),
              edit: (source) => {
                setEditingSource(source);
                setSourceDrawerOpen(true);
              },
              openWizard: (source) => {
                setWizardMode('edit');
                setWizardSource(source);
                setWizardInitialStep(2);
                setWizardOpen(true);
              },
              makePrimary: (source) => void handleSetPrimary(source),
              remove: setSourceToRemove,
              toggleScim: (source) => void handleToggleScim(source),
              rotateScimToken: (source) => void handleRotateScimToken(source),
            }}
          />
        </div>

        <GroupRulesCard
          sources={sources}
          primarySource={primarySource}
          config={config}
          mappings={mappings}
          activeRoleMode={activeRoleMode}
          primaryOrgId={primaryOrg?.orgId ?? null}
          businessUnits={businessUnits}
          canManageIdentity={canManageIdentity}
          syncing={Boolean(syncingSourceId)}
          lastSyncResult={lastSyncResult}
          onOpenPreview={() => setDryRunDrawerOpen(true)}
          onRunSync={handleRunSync}
          onRefreshAll={refreshAll}
        />
        <SyncRulesCard
          status={status}
          config={config}
          primarySource={primarySource}
          hasExternalSource={hasExternalSource}
          canManageIdentity={canManageIdentity}
          offboardWarning={status.directorySync.lastOffboardSkippedReason ?? lastSyncResult?.offboardSkippedReason ?? null}
          onRefreshAll={refreshAll}
          onReviewOverride={() => void handleRunSync(true)}
          onAddSource={() => {
            setEditingSource(null);
            setSourceDrawerOpen(true);
          }}
        />
        <Card
          span={12}
          flush
          label="User sign-in status and conflicts"
          testId="signin-people-callout"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 px-[18px] py-3.5">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <IconTile icon={UserCheck} tone={conflictCount > 0 ? 'warn' : 'blue'} size="sm" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-body font-semibold text-secondary-ink">
                    User sign-in status &amp; conflicts
                  </h2>
                  {conflictCount > 0 ? (
                    <Chip tone="warn">{pluralize(conflictCount, 'conflict')}</Chip>
                  ) : (
                    <Chip tone="good">No conflicts</Chip>
                  )}
                </div>
                <p className="mt-0.5 text-small text-mid">
                  {conflictCount > 0
                    ? `${pluralize(conflictCount, 'account')} ${conflictCount === 1 ? 'needs' : 'need'} identity reconciliation across providers. Resolve linked sign-in sources and conflicts in People.`
                    : `${countOf(status.directorySync.activeUsersCount, 'active user', 'active users')} synced across ${pluralize(sources.filter((s) => s.enabled).length, 'active provider')}. Manage user accounts, linked sign-in sources, and offboarding in People.`}
                </p>
              </div>
            </div>
            {canOpenPage('people', access) ? (
              <Link
                to={{ page: 'people', params: conflictCount > 0 ? { status: 'conflict' } : undefined }}
                data-testid="btn-signin-open-people"
                className={
                  conflictCount > 0
                    ? 'ledger-btn-primary ledger-btn-sm shrink-0'
                    : 'ledger-btn-secondary ledger-btn-sm shrink-0'
                }
              >
                {conflictCount > 0 ? 'Resolve in People' : 'Open People directory'}
                <ArrowRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              </Link>
            ) : null}
          </div>
        </Card>
        <FoldCard
          testId="disclosure-partner-federation"
          icon={Globe}
          title="Partner federation"
          finding={
            partners.length === 0
              ? 'No partner portals configured.'
              : `**${pluralize(partners.filter((p) => p.enabled).length, 'portal')}** active.`
          }
          open={partnersOpen}
          onToggle={setPartnersOpen}
        >
          <PartnerFederationTab
            partners={partners}
            allTeamsFlat={allTeamsFlat}
            defaultTeamId={config?.defaultTeamId ?? null}
            canManagePartners={canManageIdentity}
            capabilities={capabilities}
            onRefresh={refreshAll}
          />
        </FoldCard>
      </Grid>

      <SyncPreviewDrawer
        open={dryRunDrawerOpen}
        result={lastSyncResult}
        teamName={teamName}
        canManageIdentity={canManageIdentity}
        syncing={Boolean(syncingSourceId)}
        onClose={() => setDryRunDrawerOpen(false)}
        onApply={(sourceId, opts) => void handleRunSync(false, sourceId, Boolean(opts?.forceOffboard))}
      />

      {/* Setup wizard */}
      <IdpSetupWizard
        open={wizardOpen}
        mode={wizardMode}
        existingSource={wizardSource}
        initialStep={wizardInitialStep}
        existingSources={sources}
        existingMappings={mappings}
        capabilities={capabilities}
        businessUnits={businessUnits}
        allTeamsFlat={allTeamsFlat}
        status={status}
        onClose={() => setWizardOpen(false)}
        onApplied={refreshAll}
      />

      {/* Edit / Add source drawer */}
      <AccessSourceDrawer
        open={sourceDrawerOpen}
        editingSource={editingSource}
        sources={sources}
        defaultRoleMode={activeRoleMode}
        scimBaseUrl={scimBaseUrl}
        canAddSaml={canAddSaml}
        localAuthEnabled={localAuthEnabled}
        onClose={() => setSourceDrawerOpen(false)}
        onSaved={refreshAll}
      />

      {/* Remove source confirmation dialog */}
      {sourceToRemove ? (
        <Dialog
          title={`Remove "${sourceToRemove.name}"?`}
          icon={Trash2}
          tone="bad"
          busy={removingSource}
          onClose={() => setSourceToRemove(null)}
          testId="remove-source-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={removingSource}
                onClick={() => setSourceToRemove(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid={`btn-confirm-remove-source-${sourceToRemove.sourceId}`}
                disabled={removingSource}
                onClick={() => void handleConfirmRemoveSource()}
                className="ledger-btn-danger"
              >
                {removingSource ? 'Removing…' : 'Remove provider'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            Users will no longer be able to sign in or sync through{' '}
            <strong className="font-semibold text-ink">{sourceToRemove.name}</strong>. Existing
            accounts remain in the directory.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}

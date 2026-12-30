import { countOf, type IdpRoleManagementMode, type IdpSourceConfig, type IdpStatusSummary } from '@agy/shared';
import { ArrowRight, Building2, KeyRound, Laptop, Network, RefreshCw, ShieldCheck, Users } from 'lucide-react';
import { Link } from '../../router';
import { allowedViews, canOpenPage } from '../../routes';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { pluralize } from '../../utils/format';
import { Card } from '../ui/Card';
import { RequestPath, type PathStep } from '../viz';
import { isLocalProvider, sourceTypeLabel } from './signInData';
import type { AccessSummaryState } from './useAccessSummary';
import { useWhen } from './useWhen';

/** Short enough for a step. The full name is on the source below. */
const SHORT_NAME: Record<string, string> = {
  entra_id: 'Microsoft Entra',
  gcp_cloud_identity: 'Google',
  generic_oidc: 'OIDC SSO',
  saml_sso: 'SAML 2.0',
};

function minutesText(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? 'Every day' : `Every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? 'Every hour' : `Every ${minutes / 60} hours`;
  return `Every ${minutes} min`;
}

function scrollToIdpSources() {
  const target =
    document.getElementById('idp-sources-section') ??
    document.querySelector('[data-testid="idp-sources-list"]');
  if (!target) return;
  const scrollable =
    typeof window !== 'undefined' &&
    window.getComputedStyle(target).display === 'contents' &&
    target.firstElementChild instanceof HTMLElement
      ? target.firstElementChild
      : target;
  scrollable.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** From the sign-in source to the laptop, each step with its state right now. */
export function SignInPath({
  status,
  sources,
  primarySource,
  activeRoleMode,
  mappingCount,
  teamCount,
  hasExternalSource,
  summary,
  syncingId,
  canManageIdentity,
  onPreview,
  onSync,
}: {
  status: IdpStatusSummary;
  sources: readonly IdpSourceConfig[];
  primarySource: IdpSourceConfig | null;
  activeRoleMode: IdpRoleManagementMode;
  mappingCount: number;
  teamCount: number;
  hasExternalSource: boolean;
  summary: AccessSummaryState;
  syncingId: string | null;
  canManageIdentity: boolean;
  onPreview: () => void;
  onSync: () => void;
}) {
  const { access } = useSession();
  const when = useWhen();
  const accessViews = allowedViews('access', access);
  const canSeeRoles = accessViews.some((v) => v.id === 'roles');
  const canSeeDevices = accessViews.some((v) => v.id === 'devices');
  const canSeePeople = canOpenPage('people', access);
  const provider = primarySource?.provider ?? status.activeProvider;
  const local = isLocalProvider(provider);
  const broken = status.sources.filter((s) => s.overallStatus === 'action_required' || s.overallStatus === 'not_configured');
  const primaryBroken = broken.some((s) => s.sourceId === primarySource?.sourceId);
  const interval = status.syncIntervalMinutes ?? status.directorySync.syncIntervalMinutes;
  const lastSync = status.directorySync.lastSyncAt;
  const lastSyncFailedAt = status.directorySync.lastSyncFailedAt ?? null;
  const lastSyncError = status.directorySync.lastSyncError ?? null;
  const syncFailed = Boolean(
    (lastSyncFailedAt || lastSyncError) &&
      (!lastSync || (lastSyncFailedAt && Date.parse(lastSyncFailedAt) >= Date.parse(lastSync))),
  );
  const next = status.nextScheduledSyncAt ? Math.round((Date.parse(status.nextScheduledSyncAt) - Date.now()) / 60_000) : null;
  const paused = Boolean(status.directorySync.lastOffboardSkippedReason);
  const others = sources.filter((s) => s.enabled).length - 1;
  const fromGroups = activeRoleMode === 'idp_group_mapped';
  const laptops = summary.data?.devicesAndKeysVisible ? summary.data.devicesByOs.reduce((n, d) => n + d.count, 0) : null;
  const usedToday = (summary.data?.devicesByLastSeen ?? []).some((d) => d.lastSeen === 'day' && d.count > 0);

  const enabledExternal = sources.filter((s) => s.enabled && !isLocalProvider(s.provider));
  const samlOnly = enabledExternal.length > 0 && enabledExternal.every((s) => s.provider === 'saml_sso');

  const steps: PathStep[] = [
    {
      id: 'source',
      icon: local ? KeyRound : Building2,
      label: local ? 'Platform sign-in' : (SHORT_NAME[provider] ?? sourceTypeLabel(provider)),
      detail: primaryBroken ? 'Action required' : local ? 'Local accounts' : others > 0 ? `Connected (+${others} more)` : 'Connected',
      state: primaryBroken ? 'attention' : 'ok',
    },
    {
      id: 'sync',
      icon: Users,
      label: 'Directory sync',
      detail: !hasExternalSource
        ? 'Not needed'
        : samlOnly
          ? 'On sign-in / SCIM'
          : syncFailed
            ? 'Could not read directory'
            : paused
              ? 'Offboarding paused'
              : lastSync
                ? minutesText(interval)
                : 'Not run yet',
      state: !hasExternalSource ? 'off' : samlOnly ? 'ok' : syncFailed || paused || !lastSync ? 'attention' : 'ok',
    },
    {
      id: 'roles',
      icon: ShieldCheck,
      label: 'Role rules',
      detail: fromGroups ? pluralize(mappingCount, 'group') : 'Managed in console',
      state: fromGroups && mappingCount === 0 ? 'attention' : 'ok',
    },
    { id: 'teams', icon: Network, label: 'Teams', detail: pluralize(teamCount, 'team'), state: teamCount > 0 ? 'ok' : 'off' },
    ...(laptops === null
      ? []
      : [{ id: 'laptops', icon: Laptop, label: 'Devices', detail: laptops > 0 ? `${laptops.toLocaleString('en-US')} connected` : '0 enrolled', state: laptops > 0 ? 'ok' : 'off' } as const]),
  ];

  const finding = !hasExternalSource
    ? `**${countOf(status.directorySync.activeUsersCount, 'active user', 'active users')}** using platform sign-in.`
    : syncFailed
      ? `Directory could not be read${lastSyncFailedAt ? ` since ${when.clock(lastSyncFailedAt)}` : ''}.${lastSync ? ` Last succeeded ${when.clock(lastSync)}.` : ''}`
      : lastSync
        ? `Last sync ${when.clock(lastSync)}.${next !== null && next > 0 ? ` Next in ${next < 60 ? pluralize(next, 'minute') : pluralize(Math.round(next / 60), 'hour')}.` : ''}`
        : 'Not synced yet.';

  return (
    <Card
      span={12}
      icon={KeyRound}
      tone={broken.length > 0 ? 'warn' : 'good'}
      title="Authentication flow"
      finding={finding}
      testId="sign-in-path-card"
      action={
        canManageIdentity && hasExternalSource ? (
          <span className="flex flex-wrap items-center gap-2">
            <button type="button" data-testid="btn-hero-preview-sync" disabled={Boolean(syncingId)} onClick={onPreview} className="ledger-btn-secondary">
              Preview sync
            </button>
            <button type="button" data-testid="btn-hero-sync-all" disabled={Boolean(syncingId)} onClick={onSync} className="ledger-btn-secondary">
              <RefreshCw className={cn('size-3.5', syncingId === 'all' && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
              {syncingId === 'all' ? 'Syncing…' : sources.length > 1 ? 'Sync all' : 'Sync now'}
            </button>
          </span>
        ) : undefined
      }
    >
      <RequestPath label="Authentication and provisioning flow" steps={steps} live={usedToday && broken.length === 0} height={104} />
      <nav
        aria-label="Authentication flow shortcuts"
        data-testid="sign-in-path-quick-links"
        className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3"
      >
        <span className="mr-1 text-caption font-medium text-muted">Jump to</span>
        <button
          type="button"
          data-testid="sign-in-path-jump-sources"
          onClick={scrollToIdpSources}
          className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-line bg-paper px-2.5 py-1 text-small font-medium text-ink transition-colors hover:border-plot hover:bg-accent-subtle/50 hover:text-plot"
        >
          <Building2 className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
          <span>Identity providers</span>
          <span className="font-mono-tabular text-caption text-muted">({sources.length})</span>
        </button>
        {canSeeRoles ? (
          <Link
            to={{ page: 'access', view: 'roles' }}
            data-testid="sign-in-path-jump-roles"
            className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-line bg-paper px-2.5 py-1 text-small font-medium text-ink transition-colors hover:border-plot hover:bg-accent-subtle/50 hover:text-plot"
          >
            <ShieldCheck className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
            <span>Roles</span>
            <ArrowRight className="size-3 text-muted" strokeWidth={1.75} aria-hidden="true" />
          </Link>
        ) : null}
        {canSeePeople ? (
          <Link
            to={{ page: 'people' }}
            data-testid="sign-in-path-jump-teams"
            className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-line bg-paper px-2.5 py-1 text-small font-medium text-ink transition-colors hover:border-plot hover:bg-accent-subtle/50 hover:text-plot"
          >
            <Network className="size-3.5 text-muted" strokeWidth={1.75} aria-hidden="true" />
            <span>Teams</span>
            <ArrowRight className="size-3 text-muted" strokeWidth={1.75} aria-hidden="true" />
          </Link>
        ) : null}
        {laptops !== null && canSeeDevices ? (
          <Link
            to={{ page: 'access', view: 'devices' }}
            data-testid="sign-in-path-jump-devices"
            className={cn(
              'inline-flex min-h-8 items-center gap-1.5 rounded-lg border px-2.5 py-1 text-small font-medium transition-colors',
              laptops === 0
                ? 'border-accent-border bg-accent-subtle/60 text-plot hover:border-plot hover:bg-accent-subtle'
                : 'border-line bg-paper text-ink hover:border-plot hover:bg-accent-subtle/50 hover:text-plot',
            )}
          >
            <Laptop className={cn('size-3.5', laptops === 0 ? 'text-plot' : 'text-muted')} strokeWidth={1.75} aria-hidden="true" />
            <span>Devices</span>
            <span className={cn('text-caption', laptops === 0 ? 'font-semibold text-plot' : 'font-mono-tabular text-muted')}>
              {laptops === 0 ? '0 enrolled — set up' : `${laptops.toLocaleString('en-US')} connected`}
            </span>
            <ArrowRight className={cn('size-3', laptops === 0 ? 'text-plot' : 'text-muted')} strokeWidth={1.75} aria-hidden="true" />
          </Link>
        ) : null}
      </nav>
    </Card>
  );
}

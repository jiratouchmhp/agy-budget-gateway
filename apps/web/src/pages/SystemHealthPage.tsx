import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  getOpsHealthSummary,
  type ExtendedOpsHealthSummaryResponse,
} from '../api/client';
import { formatHumanDateTime, sanitizePlainText } from '../components/finops/finopsFormat';
import { StatusTag } from '../components/StatusTag';
import {
  EmptyNote,
  FactList,
  LoadError,
  PageHeader,
  Section,
  Skeleton,
  Stat,
  linkClass,
} from '../components/ui/Page';
import { Link } from '../router';
import { useSession } from '../session';
import { cn } from '../utils/cn';
import {
  formatAuthMethodLabel,
  formatLatency,
  formatProviderLabel,
  pluralize,
} from '../utils/format';

type HealthComponent = ExtendedOpsHealthSummaryResponse['components'][number];

const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g;
const PAREN_PLURAL_RE = /\b(\d+)\s+([a-zA-Z]+)\(s\)/g;

const COMPONENT_LABELS: Record<string, string> = {
  postgres: 'Database',
  redis: 'Budget cache',
  gateway: 'Gateway',
  bigquery_finops: 'Usage warehouse',
  bigquery_soc: 'Security audit log',
  cloud_trace: 'Trace API',
  model_armor: 'Model Armor',
  idp_sync: 'Directory sync',
  provider_credentials: 'Provider keys',
  scheduled_checks: 'Scheduled checks',
  alert_delivery: 'Alert delivery',
};

function labelForComponent(comp: HealthComponent): string {
  return COMPONENT_LABELS[comp.id] ?? sanitizePlainText(comp.label);
}

/**
 * Turns server probe details into plain language without internal environment variables
 * or infrastructure jargon.
 */
function formatComponentDetail(comp: HealthComponent, timeZone: string): string {
  const id: string = comp.id;
  const raw = comp.detail ?? '';

  if (id === 'postgres') {
    if (comp.status === 'healthy') return 'Connected and responding normally.';
    return 'Cannot reach the console database. Sign-in, settings, and reports are unavailable.';
  }

  if (id === 'redis') {
    if (raw.toLowerCase().includes('in-memory')) {
      return 'Using local in-memory budget checks for this deployment.';
    }
    if (comp.status === 'healthy') {
      return 'Connected with current budget limits and model lists synced.';
    }
    if (comp.status === 'degraded') {
      return 'Connected, waiting for the initial budget sync to finish.';
    }
    return 'Budget cache is unreachable. Requests are blocked until it recovers.';
  }

  if (id === 'gateway') {
    if (comp.status === 'unconfigured') {
      return 'Running in local stand-in mode. No live model gateway is connected.';
    }
    if (comp.status === 'healthy') {
      const countMatch = /\((\d+)\s+models?\s+served\)/i.exec(raw);
      return countMatch
        ? `Reachable and serving ${pluralize(Number(countMatch[1]), 'model')}.`
        : 'Reachable and serving requests.';
    }
    return sanitizePlainText(raw) || 'Model gateway did not respond to the health check.';
  }

  if (id === 'bigquery_finops') {
    if (comp.status === 'unconfigured') {
      return 'Using the local database for usage reporting. BigQuery usage table is not set up.';
    }
    return cleanServerText(raw, timeZone);
  }

  if (id === 'bigquery_soc') {
    if (comp.status === 'unconfigured') {
      return 'BigQuery security audit table is not set up.';
    }
    return cleanServerText(raw, timeZone);
  }

  if (id === 'cloud_trace') {
    if (comp.status === 'unconfigured') {
      return 'Google Cloud project is not configured for request traces.';
    }
    return cleanServerText(raw, timeZone);
  }

  if (id === 'model_armor') {
    if (comp.status === 'unconfigured') {
      return 'Turned off in Guardrails. Prompts are not screened for injection or sensitive data.';
    }
    const stripped = raw.replace(/\s*\(mode=[^)]+\)\s*/gi, '').trim();
    return cleanServerText(stripped || raw, timeZone);
  }

  if (id === 'idp_sync') {
    if (comp.status === 'unconfigured') {
      return 'Using local accounts. External identity directory sync is not set up.';
    }
    return cleanServerText(
      raw
        .replace(/\(running in jit_claims_only fallback mode\)/gi, '(updating roles only when people sign in)')
        .replace(/jit_claims_only/gi, 'sign-in only'),
      timeZone,
    );
  }

  return cleanServerText(raw, timeZone);
}

function cleanServerText(text: string, timeZone: string): string {
  const formatted = text
    .replace(ISO_TIMESTAMP_RE, (iso) => formatHumanDateTime(iso, timeZone))
    .replace(PAREN_PLURAL_RE, (_match, countStr: string, singular: string) =>
      pluralize(Number(countStr), singular),
    )
    .replace(/\b(LITELLM_INTERNAL_URL|BQ_FINOPS_TABLE|BQ_SOC_AUDIT_TABLE|GCP_PROJECT_ID)\b/g, 'deployment setting')
    .replace(/\bOps settings\b/gi, 'Guardrails')
    .replace(/\bControl Plane\b/gi, 'console');
  return sanitizePlainText(formatted);
}

function buildHealthHeadline(
  summary: ExtendedOpsHealthSummaryResponse,
  timeZone: string,
): { title: string; detail: string; tone: 'plain' | 'watch' | 'bad' } {
  const down = summary.components.filter((c) => c.status === 'down');
  const degraded = summary.components.filter((c) => c.status === 'degraded');
  const alertUnconfigured = summary.components.find(
    (c) => (c.id as string) === 'alert_delivery' && c.status === 'unconfigured',
  );
  const expiredCreds = (summary.expiringCredentials ?? []).filter((c) => c.expired);

  if (down.length > 0) {
    const first = down[0];
    const extra = down.length > 1 ? ` and ${pluralize(down.length - 1, 'other service')}` : '';
    return {
      title: `${labelForComponent(first)}${extra} ${down.length > 1 ? 'are' : 'is'} unavailable`,
      detail: formatComponentDetail(first, timeZone),
      tone: 'bad',
    };
  }

  if (expiredCreds.length > 0) {
    return {
      title: `${pluralize(expiredCreds.length, 'provider key')} expired`,
      detail:
        'Requests to models using an expired external key will fail until the key is rotated.',
      tone: 'bad',
    };
  }

  if (degraded.length > 0) {
    const first = degraded[0];
    if (degraded.length === 1) {
      const name = labelForComponent(first);
      const plural = name.endsWith('s');
      return {
        title: `${name} ${plural ? 'need' : 'needs'} attention`,
        detail: formatComponentDetail(first, timeZone),
        tone: 'watch',
      };
    }
    const names = degraded.slice(0, 3).map(labelForComponent).join(', ');
    return {
      title: `${degraded.length} checks need attention`,
      detail: `${names} ${degraded.length > 3 ? `and ${degraded.length - 3} more ` : ''}reported issues. ${formatComponentDetail(first, timeZone)}`,
      tone: 'watch',
    };
  }

  if (summary.slo24h.error5xxCount > 0) {
    return {
      title: `${pluralize(summary.slo24h.error5xxCount, 'server error')} in the last 24 hours`,
      detail: 'All connected services are responding now. Check recent requests to see what failed.',
      tone: 'watch',
    };
  }

  if (alertUnconfigured) {
    return {
      title: 'Alert emails are not configured',
      detail:
        'Core services are running, but budget alerts cannot be emailed until a mail server and recipients are set up.',
      tone: 'watch',
    };
  }

  return {
    title: 'Everything is working',
    detail: 'All configured services and scheduled checks responded normally.',
    tone: 'plain',
  };
}

function actionLinkForComponent(
  comp: HealthComponent,
  canViewSettings: boolean,
  canManageModels: boolean,
  canViewIdentity: boolean,
): { label: string; to: Parameters<typeof Link>[0]['to'] } | null {
  if (comp.status === 'healthy') return null;
  const id: string = comp.id;
  switch (id) {
    case 'alert_delivery':
      return canViewSettings
        ? { label: 'Open notification settings', to: { page: 'settings', view: 'notifications' } }
        : null;
    case 'model_armor':
      return canViewSettings ? { label: 'Open Guardrails', to: { page: 'guardrails' } } : null;
    case 'idp_sync':
      return canViewIdentity ? { label: 'Open Sign-in settings', to: { page: 'access' } } : null;
    case 'provider_credentials':
      return canManageModels
        ? { label: 'Open Provider keys', to: { page: 'models', view: 'credentials' } }
        : null;
    case 'bigquery_finops':
    case 'bigquery_soc':
      return canViewSettings
        ? { label: 'Open Usage data', to: { page: 'settings', view: 'data' } }
        : null;
    default:
      return null;
  }
}

export function SystemHealthPage() {
  const { can, tree } = useSession();
  const [summary, setSummary] = useState<ExtendedOpsHealthSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const timeZone = tree?.organizations[0]?.policy.resetTimezone || 'UTC';
  const canViewSettings = can.canManageSettingsAndGuardrails || can.canViewSettingsReadOnly;
  const canViewIdentity = can.canManageIdentityAndSync || can.canViewIdentityReadOnly;

  const loadHealth = useCallback(async (forceRefresh = false) => {
    if (forceRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    try {
      const data = await getOpsHealthSummary(forceRefresh);
      setSummary(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'System health checks could not be completed.',
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadHealth(false);
  }, [loadHealth]);

  const headline = summary ? buildHealthHeadline(summary, timeZone) : null;
  const expiringCredentials = summary?.expiringCredentials ?? [];
  const slo = summary?.slo24h ?? null;
  const hasTraffic = Boolean(slo && slo.totalRequests > 0);
  const governanceBlocksCount = slo
    ? (slo.governanceBlocksCount ??
      slo.budgetBlock429Count + slo.policyBlock403Count + slo.modelArmorBlock400Count)
    : 0;
  const authMethodEntries = slo
    ? Object.entries(slo.authMethodCounts).sort((a, b) => b[1] - a[1])
    : [];

  return (
    <div className="space-y-8" data-testid="system-health-page">
      <PageHeader
        title="System health"
        lede={
          summary
            ? `Last checked ${formatHumanDateTime(summary.generatedAt, timeZone)}.`
            : 'Live status of core services, scheduled checks, and recent traffic.'
        }
        actions={
          <button
            type="button"
            id="health-refresh-btn"
            data-testid="health-refresh-btn"
            disabled={loading || refreshing}
            onClick={() => void loadHealth(true)}
            className="ledger-btn-secondary"
          >
            <RefreshCw
              className={cn('size-3.5', refreshing && 'animate-spin')}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            {refreshing ? 'Running checks…' : 'Run checks'}
          </button>
        }
      />

      {loading && !summary ? (
        <div className="space-y-8">
          <Skeleton className="h-16 w-full" />
          <div className="grid grid-cols-2 gap-6 border-y border-line py-6 lg:grid-cols-4">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
          <Skeleton className="h-64 w-full" />
        </div>
      ) : error && !summary ? (
        <LoadError what="System health" detail={error} onRetry={() => void loadHealth(false)} />
      ) : summary && headline && slo ? (
        <>
          {/* Top plain-language summary */}
          <div
            data-testid="health-summary-statement"
            className="border-y border-line py-5"
          >
            <p
              className={cn(
                'text-title font-semibold',
                headline.tone === 'bad'
                  ? 'text-status-blocked'
                  : headline.tone === 'watch'
                    ? 'text-status-alert'
                    : 'text-ink',
              )}
            >
              {headline.title}
            </p>
            <p className="mt-1 max-w-[75ch] text-body text-mid">{headline.detail}</p>
          </div>

          {/* Expiring provider keys (shown only when keys need rotation) */}
          {expiringCredentials.length > 0 ? (
            <Section
              title="Expiring provider keys"
              hint="Rotate external keys before they expire so models hosted outside Google Cloud keep working."
              action={
                can.canManageModelsAndVault ? (
                  <Link
                    to={{ page: 'models', view: 'credentials' }}
                    data-testid="health-open-provider-vault-btn"
                    className={linkClass}
                  >
                    Open Provider keys
                  </Link>
                ) : null
              }
              testId="health-expiring-credentials"
            >
              <ul className="divide-y divide-line border-y border-line">
                {expiringCredentials.map((cred) => {
                  const statusLabel = cred.expired
                    ? cred.daysRemaining < 0
                      ? `Expired ${Math.abs(cred.daysRemaining)} days ago`
                      : 'Expired'
                    : cred.daysRemaining === 0
                      ? 'Expires today'
                      : `Expires in ${pluralize(cred.daysRemaining, 'day')}`;
                  return (
                    <li
                      key={cred.credentialId}
                      data-testid={`health-expiring-cred-${cred.credentialId}`}
                      className="flex flex-wrap items-center justify-between gap-3 py-3"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-body font-medium text-ink">{cred.displayName}</span>
                          <StatusTag
                            label={statusLabel}
                            tone={cred.expired ? 'blocked' : 'alert'}
                          />
                        </div>
                        <p className="mt-0.5 text-small text-muted">
                          {formatProviderLabel(cred.provider)} · Expires{' '}
                          {formatHumanDateTime(cred.expiresAt, timeZone)}
                        </p>
                      </div>
                      {can.canManageModelsAndVault ? (
                        <Link
                          to={{ page: 'models', view: 'credentials' }}
                          className={cn(linkClass, 'shrink-0 text-body')}
                        >
                          Rotate key
                        </Link>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </Section>
          ) : null}

          {/* Last 24 hours traffic */}
          <Section
            title="Last 24 hours"
            action={
              can.canViewFinopsAndToolAudit && hasTraffic ? (
                <Link to={{ page: 'costs', view: 'requests' }} className={linkClass}>
                  Inspect requests
                </Link>
              ) : null
            }
          >
            {!hasTraffic ? (
              <div className="border-y border-line">
                <EmptyNote
                  title="No requests in the last 24 hours"
                  body="Request volume, failure counts, and response times appear here once people start using models through the gateway."
                />
              </div>
            ) : (
              <div
                data-testid="health-kpi-availability"
                className="grid grid-cols-1 gap-6 border-y border-line py-5 sm:grid-cols-2 lg:grid-cols-4"
              >
                <Stat
                  label="Requests"
                  value={slo.totalRequests.toLocaleString('en-US')}
                  note={`${slo.successCount.toLocaleString('en-US')} succeeded`}
                />
                <Stat
                  label="Failures"
                  value={slo.error5xxCount.toLocaleString('en-US')}
                  tone={slo.error5xxCount > 0 ? 'bad' : 'plain'}
                  note={
                    governanceBlocksCount > 0 || slo.downgradeCount > 0
                      ? `${governanceBlocksCount.toLocaleString('en-US')} stopped by policy · ${slo.downgradeCount.toLocaleString('en-US')} moved to cheaper model`
                      : 'Server errors in the last 24 hours'
                  }
                />
                <Stat
                  label="Median latency"
                  value={
                    slo.p50LatencyMs !== null ? formatLatency(slo.p50LatencyMs) : 'Not measured'
                  }
                  note={
                    slo.avgBudgetCheckMs !== null
                      ? `Budget check averages ${slo.avgBudgetCheckMs}ms`
                      : undefined
                  }
                />
                <Stat
                  label="Slow latency (95th)"
                  value={
                    slo.p95LatencyMs !== null ? formatLatency(slo.p95LatencyMs) : 'Not measured'
                  }
                  note={
                    slo.p95TtftMs !== null
                      ? `First token at 95th: ${formatLatency(slo.p95TtftMs)}`
                      : undefined
                  }
                />
              </div>
            )}
          </Section>

          {/* Dependency checks hairline list */}
          <Section
            title="Services and connections"
            hint="Normal services are shown without a status label. Anything needing attention is marked."
          >
            <ul className="divide-y divide-line border-y border-line">
              {summary.components.map((comp) => {
                const label = labelForComponent(comp);
                const detail = formatComponentDetail(comp, timeZone);
                const action = actionLinkForComponent(
                  comp,
                  canViewSettings,
                  can.canManageModelsAndVault,
                  canViewIdentity,
                );
                const isDegradedIdp = comp.id === 'idp_sync' && comp.status === 'degraded';

                return (
                  <li
                    key={comp.id}
                    data-testid={`health-component-${comp.id}`}
                    className="py-3.5"
                  >
                    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="text-body font-medium text-ink">{label}</span>
                        {comp.status === 'down' ? (
                          <StatusTag label="Unavailable" tone="blocked" />
                        ) : comp.status === 'degraded' ? (
                          <StatusTag label="Needs attention" tone="alert" />
                        ) : comp.status === 'unconfigured' ? (
                          <span className="text-caption text-muted">Not set up</span>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-4">
                        {action ? (
                          <Link to={action.to} className={cn(linkClass, 'text-small')}>
                            {action.label}
                          </Link>
                        ) : null}
                        {comp.latencyMs !== null ? (
                          <span className="font-mono-tabular text-small text-muted">
                            {formatLatency(comp.latencyMs)}
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <p className="mt-1 max-w-[78ch] text-small text-mid">{detail}</p>

                    {isDegradedIdp ? (
                      <div
                        data-testid="idp-sync-degraded-guidance"
                        className="mt-2 border-l-2 border-status-alert pl-3 text-small text-mid"
                      >
                        Check the directory reader permission and run a dry-run sync in Sign-in
                        settings to restore automatic updates.
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </Section>

          {/* Workstation posture & connection types */}
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
            <Section
              title="Workstation connections"
              action={
                canViewSettings ? (
                  <Link
                    to={{ page: 'settings', view: 'workstations' }}
                    className={linkClass}
                  >
                    Manage policy
                  </Link>
                ) : null
              }
            >
              <FactList
                items={[
                  {
                    label: 'Device certificates (mTLS)',
                    value: summary.workstationAuth.mtlsEnabled ? 'Enabled' : 'Not enabled',
                  },
                  {
                    label: 'Legacy static keys',
                    value: summary.workstationAuth.allowPhase1StaticKeys
                      ? 'Allowed'
                      : 'Turned off',
                  },
                  {
                    label: 'Active static keys',
                    value: summary.workstationAuth.activePhase1Keys.toLocaleString('en-US'),
                  },
                  {
                    label: 'Active secure connections',
                    value: summary.workstationAuth.activeLoopbackKeys.toLocaleString('en-US'),
                  },
                  {
                    label: 'Keys expiring within 7 days',
                    value: (
                      <span
                        className={
                          summary.workstationAuth.expiringWithin7dKeys > 0
                            ? 'text-status-alert'
                            : undefined
                        }
                      >
                        {summary.workstationAuth.expiringWithin7dKeys.toLocaleString('en-US')}
                      </span>
                    ),
                  },
                ]}
              />
              {can.canManageDevicesAndKeys ? (
                <div className="mt-3">
                  <Link to={{ page: 'access', view: 'keys' }} className={linkClass}>
                    View active keys
                  </Link>
                </div>
              ) : null}
            </Section>

            <Section title="Connection types in the last 24 hours">
              {authMethodEntries.length === 0 ? (
                <p className="border-t border-line py-4 text-body text-mid">
                  No requests in the last 24 hours.
                </p>
              ) : (
                <FactList
                  items={authMethodEntries.map(([method, count]) => {
                    const share =
                      slo.totalRequests > 0 ? Math.round((count / slo.totalRequests) * 100) : 0;
                    return {
                      label: formatAuthMethodLabel(method),
                      value: `${count.toLocaleString('en-US')} (${share}%)`,
                    };
                  })}
                />
              )}
            </Section>
          </div>
        </>
      ) : null}
    </div>
  );
}

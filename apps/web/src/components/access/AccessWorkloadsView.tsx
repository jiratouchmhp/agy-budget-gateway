import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  describeWorkloadBudgets,
  type SeriesResponse,
  type ServiceAccount,
  type ServiceAccountStatus,
} from '@agy/shared';
import {
  Bot,
  ChartNoAxesColumn,
  Check,
  Code2,
  Copy,
  Gauge,
  ShieldOff,
  Terminal,
} from 'lucide-react';
import {
  getOpsSettings,
  listServiceAccountsPage,
  revokeServiceAccount,
  type PaginatedServiceAccountsResponse,
} from '../../api/client';
import { getSeries } from '../../api/series';
import { useRoute } from '../../router';
import { hasAdminRole, useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatShortDate } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { useToast } from '../ToastProvider';
import { CapMeter, Legend } from '../ui/Bars';
import { Card, Grid } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { EmptyArt } from '../ui/EmptyArt';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { ColumnChart, Sparkline, formatMoney } from '../viz';
import { WorkloadDrawer, useTeamOptions } from './WorkloadDrawer';
import { FilterSelect, RefreshButton, SearchField, Toolbar, useCopy, useSearchBox } from './controls';
import { useWhen } from './useWhen';

type Status = 'all' | ServiceAccountStatus;
type SnippetTab = 'github' | 'gitlab' | 'curl';

const STATUSES = [
  { value: 'active', label: 'Active' },
  { value: 'revoked', label: 'Revoked' },
  { value: 'all', label: 'All statuses' },
] as const;
const COLORS = ['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)', 'var(--viz-4)'];
/** The server gives the spend of at most this many at once. */
const MAX_WITH_SPEND = 100;
const MAX_METERS = 6;

const toStatus = (raw: string | undefined): Status => (raw === 'revoked' || raw === 'all' ? raw : 'active');

function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** Resolves the public Gateway host and expected OIDC audience for workload exchange snippets. */
export function resolveWorkloadEndpoints(opts: {
  gatewayPublicHost?: string | null;
  controlPlaneHost?: string | null;
  brokerPublicUrl?: string | null;
  wifAudience?: string | null;
}): { gatewayBase: string; exchangeUrl: string; audience: string } {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? trimTrailingSlash(window.location.origin)
      : 'https://console.example.com';

  const fromBroker = opts.brokerPublicUrl
    ? trimTrailingSlash(opts.brokerPublicUrl)
        .replace(/\/agy-broker$/i, '')
        .replace(/\/api\/v1\/broker$/i, '')
    : '';

  const gatewayBase =
    (opts.gatewayPublicHost && trimTrailingSlash(opts.gatewayPublicHost)) ||
    fromBroker ||
    origin;

  const exchangeUrl = `${gatewayBase}/agy-broker/workload-exchange`;

  let defaultAudience = origin;
  if (opts.controlPlaneHost?.trim()) {
    try {
      defaultAudience = new URL(opts.controlPlaneHost.trim()).origin;
    } catch {
      defaultAudience = trimTrailingSlash(opts.controlPlaneHost);
    }
  }
  const audience = opts.wifAudience?.trim() || defaultAudience;
  return { gatewayBase, exchangeUrl, audience };
}

function buildWorkloadSnippet(
  tab: SnippetTab,
  sa: ServiceAccount,
  endpoints: { gatewayBase: string; exchangeUrl: string; audience: string },
): string {
  const modelExample = sa.allowedModelIds?.[0] ?? 'gemini-2.5-pro';
  if (tab === 'github') {
    return `permissions:
  id-token: write
  contents: read

jobs:
  ai-task:
    runs-on: ubuntu-latest
    steps:
      - name: Request GitHub OIDC token and exchange for short-lived gateway token
        run: |
          OIDC_JWT="$(curl -fsSL -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \\
            "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=${endpoints.audience}" | jq -r .value)"

          ACCESS_TOKEN="$(curl -fsSL -X POST "${endpoints.exchangeUrl}" \\
            -H "Content-Type: application/json" \\
            -d "{\\"saId\\":\\"${sa.saId}\\",\\"oidcToken\\":\\"$OIDC_JWT\\"}" | jq -r .accessToken)"

          curl -fsSL -X POST "${endpoints.gatewayBase}/v1/chat/completions" \\
            -H "Authorization: Bearer $ACCESS_TOKEN" \\
            -H "Content-Type: application/json" \\
            -d '{"model":"${modelExample}","messages":[{"role":"user","content":"Summarize this PR"}]}'`;
  }

  if (tab === 'gitlab') {
    return `ai_job:
  image: curlimages/curl:8.10.1
  id_tokens:
    AGY_OIDC_TOKEN:
      aud: "${endpoints.audience}"
  script:
    - |
      ACCESS_TOKEN="$(curl -fsSL -X POST "${endpoints.exchangeUrl}" \\
        -H "Content-Type: application/json" \\
        -d "{\\"saId\\":\\"${sa.saId}\\",\\"oidcToken\\":\\"$AGY_OIDC_TOKEN\\"}" \\
        | sed -n 's/.*"accessToken":"\\([^"]*\\)".*/\\1/p')"

      curl -fsSL -X POST "${endpoints.gatewayBase}/v1/chat/completions" \\
        -H "Authorization: Bearer $ACCESS_TOKEN" \\
        -H "Content-Type: application/json" \\
        -d '{"model":"${modelExample}","messages":[{"role":"user","content":"Review this merge request"}]}'`;
  }

  return `# 1. Obtain an OIDC JWT from your CI provider with audience:
#    ${endpoints.audience}
#
# 2. Exchange the OIDC JWT for a short-lived workload token:
ACCESS_TOKEN="$(curl -fsSL -X POST "${endpoints.exchangeUrl}" \\
  -H "Content-Type: application/json" \\
  -d '{"saId":"${sa.saId}","oidcToken":"'"$OIDC_TOKEN"'"}' | jq -r .accessToken)"

# 3. Call the AI Gateway with the short-lived token:
curl -fsSL -X POST "${endpoints.gatewayBase}/v1/chat/completions" \\
  -H "Authorization: Bearer $ACCESS_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${modelExample}","messages":[{"role":"user","content":"Hello from CI"}]}'`;
}

export function WorkloadIntegrationDialog({
  workload,
  gatewayPublicHost,
  controlPlaneHost,
  brokerPublicUrl,
  justCreated = false,
  onClose,
}: {
  workload: ServiceAccount;
  gatewayPublicHost?: string | null;
  controlPlaneHost?: string | null;
  brokerPublicUrl?: string | null;
  justCreated?: boolean;
  onClose: () => void;
}) {
  const { copied, copy } = useCopy();
  const [tab, setTab] = useState<SnippetTab>(() => {
    if (workload.wifIssuer.includes('gitlab')) return 'gitlab';
    if (workload.wifIssuer.includes('github')) return 'github';
    return 'curl';
  });

  const endpoints = useMemo(
    () =>
      resolveWorkloadEndpoints({
        gatewayPublicHost,
        controlPlaneHost,
        brokerPublicUrl,
        wifAudience: workload.wifAudience,
      }),
    [gatewayPublicHost, controlPlaneHost, brokerPublicUrl, workload.wifAudience],
  );

  const snippet = useMemo(
    () => buildWorkloadSnippet(tab, workload, endpoints),
    [tab, workload, endpoints],
  );

  const facts = [
    { key: 'saId', label: 'Workload ID (saId)', value: workload.saId },
    { key: 'exchange', label: 'Token exchange endpoint (POST)', value: endpoints.exchangeUrl },
    { key: 'audience', label: 'Required OIDC audience', value: endpoints.audience },
  ];

  return (
    <Dialog
      title={justCreated ? `Workload “${workload.name}” is ready` : `Setup guide · ${workload.name}`}
      icon={Terminal}
      tone={justCreated ? 'good' : 'blue'}
      size="lg"
      onClose={onClose}
      testId="workload-integration-guide-dialog"
      footer={
        <button type="button" onClick={onClose} className="ledger-btn-primary">
          Done
        </button>
      }
    >
      <div className="space-y-4">
        <p className="text-small text-mid">
          Exchange an upstream OIDC JWT at the gateway broker endpoint to receive a short-lived token scoped to this workload&apos;s monthly budget and model allowlist.
        </p>

        <dl className="divide-y divide-line rounded-xl border border-line bg-paper px-3.5">
          {facts.map((fact) => {
            const isCopied = copied === fact.key;
            const Icon = isCopied ? Check : Copy;
            return (
              <div key={fact.key} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="min-w-0 flex-1">
                  <dt className="text-caption text-muted">{fact.label}</dt>
                  <dd
                    data-testid={`workload-guide-${fact.key}`}
                    className="mt-0.5 break-all font-code text-small font-medium text-ink select-all"
                  >
                    {fact.value}
                  </dd>
                </div>
                <button
                  type="button"
                  data-testid={`btn-copy-workload-${fact.key}`}
                  onClick={() => copy(fact.key, fact.value)}
                  className="ledger-btn-secondary ledger-btn-sm shrink-0"
                >
                  <Icon className={cn('size-3.5', isCopied && 'text-good')} aria-hidden="true" />
                  {isCopied ? 'Copied' : 'Copy'}
                </button>
              </div>
            );
          })}
        </dl>

        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Segmented
              label="Choose CI/CD integration example"
              value={tab}
              onChange={setTab}
              options={[
                { id: 'github', label: 'GitHub Actions' },
                { id: 'gitlab', label: 'GitLab CI' },
                { id: 'curl', label: 'curl' },
              ]}
            />
            <button
              type="button"
              data-testid="btn-copy-workload-snippet"
              onClick={() => copy(`snippet-${tab}`, snippet)}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              {copied === `snippet-${tab}` ? (
                <Check className="size-3.5 text-good" aria-hidden="true" />
              ) : (
                <Copy className="size-3.5" aria-hidden="true" />
              )}
              {copied === `snippet-${tab}` ? 'Snippet copied' : 'Copy snippet'}
            </button>
          </div>
          <pre
            data-testid="workload-integration-snippet"
            tabIndex={0}
            className="max-h-72 overflow-auto rounded-xl border border-line bg-paper p-3.5 font-code text-caption leading-relaxed text-ink"
          >
            {snippet}
          </pre>
        </div>
      </div>
    </Dialog>
  );
}

/** This month's spend of each workload. They spend under their own id, like a person. */
function useWorkloadSpend(accounts: readonly ServiceAccount[] | null, tick: number) {
  const ids = (accounts ?? []).slice(0, MAX_WITH_SPEND).map((a) => a.saId).join(',');
  const [series, setSeries] = useState<SeriesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!ids) return;
    const stop = new AbortController();
    setError(null);
    getSeries(['spend_by_person'], { userIds: ids.split(',').map((id) => `sa:${id}`) }, stop.signal)
      .then(setSeries)
      .catch((err) => {
        if (!stop.signal.aborted) setError(err instanceof Error ? err.message : 'Try again in a moment.');
      });
    return () => stop.abort();
  }, [ids, tick]);
  const byId = useMemo(() => new Map((series?.spendByPerson ?? []).map((r) => [r.userId.replace(/^sa:/, ''), r])), [series]);
  return { days: series?.days ?? [], byId, ready: Boolean(series), error };
}

type Spend = ReturnType<typeof useWorkloadSpend>;

function BudgetsCard({ accounts, spend, onRetry }: { accounts: readonly ServiceAccount[]; spend: Spend; onRetry: () => void }) {
  const rows = accounts
    .map((a) => ({ a, spentUsd: spend.byId.get(a.saId)?.totalUsd ?? 0, capUsd: a.monthlyUsdLimit }))
    .sort((x, y) => (y.capUsd > 0 ? y.spentUsd / y.capUsd : 0) - (x.capUsd > 0 ? x.spentUsd / x.capUsd : 0));
  return (
    <Card
      span={5}
      icon={Gauge}
      title="Spend against budget"
      finding={spend.ready ? describeWorkloadBudgets(rows.map((r) => ({ name: r.a.name, ...r }))) : null}
      info="Each workload has its own monthly spending limit. Requests are blocked once the limit is reached until the next billing cycle."
      testId="workload-budgets-card"
    >
      {spend.error ? (
        <LoadError what="Spend" detail={spend.error} onRetry={onRetry} />
      ) : !spend.ready ? (
        <Skeleton className="h-[230px] w-full" />
      ) : (
        <>
          <ul className="space-y-3.5">
            {rows.slice(0, MAX_METERS).map(({ a, spentUsd, capUsd }) => (
              <li key={a.saId}>
                <p className="mb-1.5 flex items-baseline justify-between gap-3 text-small">
                  <span className="min-w-0 truncate font-medium text-ink" title={a.name}>
                    {a.name}
                  </span>
                  <span className="shrink-0 font-mono-tabular text-mid">
                    <b className="font-semibold text-ink">{formatMoney(spentUsd)}</b> of {formatMoney(capUsd)}
                  </span>
                </p>
                <CapMeter usedPct={capUsd > 0 ? (100 * spentUsd) / capUsd : spentUsd > 0 ? 100 : 0} label={a.name} />
              </li>
            ))}
          </ul>
          {rows.length > MAX_METERS ? <p className="mt-3 text-small text-muted">{rows.length - MAX_METERS} more in the list</p> : null}
        </>
      )}
    </Card>
  );
}

function DailySpendCard({ accounts, spend, onRetry }: { accounts: readonly ServiceAccount[]; spend: Spend; onRetry: () => void }) {
  const ranked = accounts
    .map((a) => ({ id: a.saId, label: a.name, values: spend.byId.get(a.saId)?.values ?? [], total: spend.byId.get(a.saId)?.totalUsd ?? 0 }))
    .filter((r) => r.total > 0)
    .sort((x, y) => y.total - x.total);
  const top = ranked.slice(0, ranked.length > COLORS.length ? COLORS.length - 1 : COLORS.length).map((r, i) => ({ ...r, color: COLORS[i] }));
  const rest = ranked.slice(top.length);
  const series =
    rest.length > 0
      ? [
          ...top,
          {
            id: 'rest',
            label: `${rest.length} others`,
            color: 'var(--viz-0)',
            total: rest.reduce((n, r) => n + r.total, 0),
            values: spend.days.map((_, i) => rest.reduce((n, r) => n + (r.values[i] ?? 0), 0)),
          },
        ]
      : top;
  const total = series.reduce((n, r) => n + r.total, 0);
  const labels = spend.days.map((d) => formatShortDate(d));
  return (
    <Card
      span={7}
      icon={ChartNoAxesColumn}
      title="Spend by day"
      finding={total > 0 ? `**${formatMoney(total)}** this month.` : null}
      testId="workload-daily-card"
    >
      {spend.error ? (
        <LoadError what="Spend" detail={spend.error} onRetry={onRetry} />
      ) : !spend.ready ? (
        <Skeleton className="h-[280px] w-full" />
      ) : total === 0 ? (
        <EmptyArt size="sm" scene="chart" title="No spend this month" detail="Columns appear here after the first request." />
      ) : (
        <ColumnChart
          label="Spend of workloads by day"
          height={220}
          stacked
          x={labels}
          series={series}
          header={<Legend items={series.map((r) => ({ label: r.label, color: r.color }))} />}
          table={{
            columns: ['Day', ...series.map((r) => r.label)],
            rows: spend.days.map((_, i) => [labels[i], ...series.map((r) => formatMoney(r.values[i] ?? 0))]),
          }}
        />
      )}
    </Card>
  );
}

export function AccessWorkloadsView({
  open,
  onOpen,
  onClose,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { route, setParams } = useRoute();
  const { role, capabilities } = useSession();
  const { pushToast } = useToast();
  const when = useWhen();
  const teams = useTeamOptions();
  const canManage = hasAdminRole(role, capabilities?.authMode);
  const query = route.params.q ?? '';
  const status = toStatus(route.params.status);

  const [pageData, setPageData] = useState<PaginatedServiceAccountsResponse | null>(null);
  const [place, setPlace] = useState({ page: 1, size: 25, of: '' });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [editing, setEditing] = useState<ServiceAccount | null>(null);
  const [guideTarget, setGuideTarget] = useState<{ sa: ServiceAccount; justCreated: boolean } | null>(null);
  const [toRevoke, setToRevoke] = useState<ServiceAccount | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [hosts, setHosts] = useState<{ gatewayPublicHost?: string; controlPlaneHost?: string }>({});
  const [search, setSearch] = useSearchBox(query, (next) => setParams({ q: next || undefined }, { replace: true }));
  const filters = `${status}|${query}`;
  const page = place.of === filters ? place.page : 1;
  const accounts = pageData?.serviceAccounts ?? null;
  const spend = useWorkloadSpend(accounts, tick);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let active = true;
    getOpsSettings()
      .then((s) => {
        if (active) {
          setHosts({
            gatewayPublicHost: s.gatewayPublicHost,
            controlPlaneHost: s.controlPlaneHost,
          });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    setBusy(true);
    setError(null);
    listServiceAccountsPage({
      status,
      search: query.trim() || undefined,
      page,
      pageSize: place.size,
    })
      .then((res) => current && setPageData(res))
      .catch((err) => current && setError(err instanceof Error ? err.message : 'Unable to load workloads.'))
      .finally(() => current && setBusy(false));
    return () => {
      current = false;
    };
  }, [status, query, page, place.size, tick]);

  const teamNames = useMemo(() => new Map(teams.map((t) => [t.teamId, t])), [teams]);
  const teamText = (id: string) => {
    const team = teamNames.get(id);
    return team ? `${team.buName} / ${team.teamName}` : id;
  };
  const totalCount = pageData?.total ?? 0;
  const totalPages = Math.max(1, pageData?.totalPages ?? Math.ceil(totalCount / place.size));
  const currentPage = Math.min(page, totalPages);
  const shown = accounts ?? [];

  async function revoke() {
    if (!toRevoke) return;
    const account = toRevoke;
    setRevoking(true);
    try {
      await revokeServiceAccount(account.saId, 'admin_console_revocation');
      setToRevoke(null);
      pushToast({ variant: 'success', title: `Revoked "${account.name}"`, description: 'Requests from this workload will be rejected immediately.' });
      reload();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Could not revoke workload', description: err instanceof Error ? err.message : 'Try again in a moment.' });
    } finally {
      setRevoking(false);
    }
  }

  const none = accounts?.length === 0;
  const neverAny = none && status === 'active' && !query;

  return (
    <div data-testid="workload-identities-panel">
      <Grid>
        {none || (!accounts && error) ? null : (
          <>
            <BudgetsCard accounts={accounts ?? []} spend={spend} onRetry={reload} />
            <DailySpendCard accounts={accounts ?? []} spend={spend} onRetry={reload} />
          </>
        )}

        <Card span={12} flush label="Workloads">
          <Toolbar end={<RefreshButton label="Refresh workloads" busy={busy} onClick={reload} />}>
            <SearchField
              id="workloads-search-input"
              testId="workloads-search-input"
              label="Search workloads by name, issuer or subject"
              placeholder="Search workloads, issuer, or ID"
              clearLabel="Clear workload search"
              value={search}
              onChange={setSearch}
            />
            <FilterSelect
              id="workloads-status-filter"
              label="Filter workloads by status"
              value={status}
              onChange={(next) => setParams({ status: next === 'active' ? undefined : next }, { replace: true })}
              options={STATUSES}
            />
          </Toolbar>

          {error ? (
            <div className="px-[18px] pb-[18px]">
              <LoadError what="Workloads" detail={error} onRetry={reload} />
            </div>
          ) : !accounts ? (
            <div className="px-[18px] pb-[18px]" aria-busy="true">
              <Skeleton className="h-60 w-full" />
            </div>
          ) : shown.length === 0 ? (
            <EmptyArt
              className="border-t border-line"
              scene={neverAny ? 'list' : 'search'}
              title={neverAny ? 'No workloads yet' : query.trim() ? 'No workloads match your search' : 'No workloads with this status'}
              detail={neverAny ? 'Allow CI/CD pipelines to call models using federated workload identity with a dedicated monthly spending limit.' : undefined}
              action={
                query.trim() ? (
                  <button type="button" onClick={() => setSearch('')} className="ledger-btn-secondary">
                    Clear search
                  </button>
                ) : canManage ? (
                  <button type="button" onClick={onOpen} className="ledger-btn-secondary">
                    Add workload
                  </button>
                ) : undefined
              }
            />
          ) : (
            <Table
              bare
              label="Workloads"
              minWidth={1020}
              footer={
                totalCount > place.size || currentPage > 1 ? (
                  <PaginationBar
                    page={currentPage}
                    pageSize={place.size}
                    total={totalCount}
                    totalPages={totalPages}
                    itemLabel="workloads"
                    onPageChange={(next) => setPlace((p) => ({ ...p, page: next, of: filters }))}
                    onPageSizeChange={(size) => setPlace({ page: 1, size, of: filters })}
                  />
                ) : null
              }
            >
              <thead>
                <tr>
                  <Th>Workload</Th>
                  <Th>Team</Th>
                  <Th>Federated identity</Th>
                  <Th>Scope &amp; IPs</Th>
                  <Th>This month</Th>
                  <Th>Last used</Th>
                  <Th align="right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {shown.map((a) => {
                  const row = spend.byId.get(a.saId);
                  const modelCount = a.allowedModelIds?.length ?? 0;
                  return (
                    <tr key={a.saId} data-testid={`workload-row-${a.saId}`}>
                      <td className="max-w-[260px]">
                        <div className="flex items-start gap-2.5">
                          <IconTile icon={Bot} tone={a.status === 'revoked' ? 'plain' : 'blue'} size="sm" />
                          <div className="min-w-0">
                            <p className="flex flex-wrap items-center gap-1.5 font-medium text-ink">
                              {a.name}
                              {a.status === 'revoked' ? <Chip tone="bad">Revoked</Chip> : null}
                            </p>
                            <p
                              data-testid={`workload-said-${a.saId}`}
                              className="truncate font-code text-caption text-mid"
                              title={a.saId}
                            >
                              {a.saId}
                            </p>
                            {a.description ? (
                              <p className="truncate text-caption text-muted" title={a.description}>
                                {a.description}
                              </p>
                            ) : null}
                          </div>
                        </div>
                      </td>
                      <td className="max-w-[160px]">
                        <p className="truncate text-ink" title={teamText(a.teamId)}>
                          {teamNames.get(a.teamId)?.teamName ?? a.teamId}
                        </p>
                        <p className="truncate text-caption text-muted" title={teamText(a.teamId)}>
                          {teamNames.get(a.teamId)?.buName}
                        </p>
                      </td>
                      <td className="max-w-[210px] font-code text-caption">
                        <p className="truncate text-ink" title={a.wifSubjectPattern}>
                          {a.wifSubjectPattern}
                        </p>
                        <p className="truncate text-muted" title={a.wifIssuer}>
                          {a.wifIssuer}
                        </p>
                      </td>
                      <td className="max-w-[150px] text-mid">
                        <p className="truncate text-caption text-ink">
                          {modelCount > 0
                            ? `${modelCount} ${modelCount === 1 ? 'model' : 'models'}`
                            : 'All models'}
                        </p>
                        <p
                          className="truncate font-mono-tabular text-caption text-muted"
                          title={a.allowedCidrs.length > 0 ? a.allowedCidrs.join(', ') : 'Any IP'}
                        >
                          {a.allowedCidrs.length > 0
                            ? `${a.allowedCidrs.slice(0, 1).join(', ')}${a.allowedCidrs.length > 1 ? ` +${a.allowedCidrs.length - 1}` : ''}`
                            : 'Any IP'}
                        </p>
                      </td>
                      <td className="whitespace-nowrap">
                        {row ? (
                          <span className="flex items-center gap-3">
                            {row.totalUsd > 0 ? (
                              <span className="w-[72px]">
                                <Sparkline values={row.values} color="var(--viz-1)" label={`Spend of ${a.name} by day`} />
                              </span>
                            ) : null}
                            <span className="font-mono-tabular">
                              <b className="block font-semibold text-ink">{formatMoney(row.totalUsd)}</b>
                              <span className="block text-caption text-muted">of {formatMoney(a.monthlyUsdLimit)}</span>
                            </span>
                          </span>
                        ) : (
                          <span className="font-mono-tabular text-muted">Budget {formatMoney(a.monthlyUsdLimit)}</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap text-mid">{a.lastUsedAt ? when.time(a.lastUsedAt) : 'Not used yet'}</td>
                      <td className="text-right whitespace-nowrap">
                        {a.status === 'active' ? (
                          <span className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              data-testid={`setup-workload-${a.saId}`}
                              onClick={() => setGuideTarget({ sa: a, justCreated: false })}
                              className="ledger-btn-secondary ledger-btn-sm"
                            >
                              <Code2 className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                              Setup snippet
                            </button>
                            {canManage ? (
                              <>
                                <button
                                  type="button"
                                  data-testid={`edit-workload-${a.saId}`}
                                  onClick={() => setEditing(a)}
                                  className="ledger-btn-secondary ledger-btn-sm"
                                >
                                  Edit
                                </button>
                                <button
                                  type="button"
                                  data-testid={`revoke-workload-${a.saId}`}
                                  onClick={() => setToRevoke(a)}
                                  className="ledger-btn-secondary ledger-btn-sm text-status-blocked"
                                >
                                  Revoke
                                </button>
                              </>
                            ) : null}
                          </span>
                        ) : (
                          <span className="text-muted">–</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
        </Card>
      </Grid>

      <WorkloadDrawer
        open={open || editing !== null}
        editing={editing}
        onClose={() => {
          setEditing(null);
          onClose();
        }}
        onCreated={(saved, isNew) => {
          setEditing(null);
          reload();
          if (isNew) {
            setGuideTarget({ sa: saved, justCreated: true });
          }
        }}
      />

      {guideTarget ? (
        <WorkloadIntegrationDialog
          workload={guideTarget.sa}
          gatewayPublicHost={hosts.gatewayPublicHost}
          controlPlaneHost={hosts.controlPlaneHost}
          brokerPublicUrl={capabilities.brokerPublicUrl}
          justCreated={guideTarget.justCreated}
          onClose={() => setGuideTarget(null)}
        />
      ) : null}

      {toRevoke ? (
        <Dialog
          title={`Revoke "${toRevoke.name}"?`}
          icon={ShieldOff}
          tone="bad"
          busy={revoking}
          onClose={() => setToRevoke(null)}
          testId="revoke-workload-dialog"
          footer={
            <>
              <button type="button" disabled={revoking} onClick={() => setToRevoke(null)} className="ledger-btn-secondary">
                Cancel
              </button>
              <button
                type="button"
                data-testid={`confirm-revoke-workload-${toRevoke.saId}`}
                disabled={revoking}
                onClick={() => void revoke()}
                className="ledger-btn-danger"
              >
                {revoking ? 'Revoking…' : 'Revoke workload'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            All pipelines authenticating as <strong className="font-semibold text-ink">{toRevoke.name}</strong> will lose access
            immediately.
          </p>
        </Dialog>
      ) : null}
    </div>
  );
}

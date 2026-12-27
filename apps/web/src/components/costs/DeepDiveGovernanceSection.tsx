import { useMemo, useState } from 'react';
import type {
  DeepDiveGovernanceResponse,
  DeepDiveSessionRow,
  PromptLengthGranularBucket,
} from '@agy/shared';
import {
  AlertOctagon,
  ArrowRightLeft,
  Layers,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react';
import { formatScopeLabel } from '../../utils/format';
import { inferVendorFromModel } from '../icons/BrandIcons';
import { BarList, Legend } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Face, VendorMark } from '../ui/Face';
import { Segmented } from '../ui/KpiTabs';
import { LoadError, Skeleton } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import {
  ColumnChart,
  MatrixHeatmap,
  formatCount,
  formatMoney,
  formatMoneyShort,
  type ColumnSeries,
  type MatrixAxisItem,
  type MatrixCell,
} from '../viz';
import {
  formatShare,
  formatTokenCount,
  resolveModelDisplayName,
} from './costsUtils';
import type { SeriesState } from './hooks';

const TIER_ORDER: ReadonlyArray<{
  id: PromptLengthGranularBucket['id'];
  shortLabel: string;
}> = [
  { id: 'le_100k', shortLabel: '<=100k' },
  { id: '100k_200k', shortLabel: '100k–200k' },
  { id: '200k_272k', shortLabel: '200k–272k' },
  { id: 'gt_272k', shortLabel: '>272k' },
];

const BUDGET_ACTION_META: ReadonlyArray<{
  action: string;
  label: string;
  color: string;
  enforced: boolean;
}> = [
  { action: 'ALLOW', label: 'Allowed', color: 'var(--viz-1)', enforced: false },
  { action: 'DOWNGRADE', label: 'Downgraded', color: 'var(--hot-fill)', enforced: true },
  { action: 'BLOCK', label: 'Blocked', color: 'var(--bad-fill)', enforced: true },
  { action: 'SHADOW_DOWNGRADE', label: 'Monitor-only downgrade', color: 'var(--warn-fill)', enforced: true },
  { action: 'SHADOW_BLOCK', label: 'Monitor-only block', color: 'var(--viz-3)', enforced: true },
];

function formatErrorCauseLabel(errorCode: string, httpStatus: number | null): string {
  const code = errorCode.trim().toUpperCase();
  if (code.includes('BUDGET_HARD_STOP') || code.includes('BUDGET_EXCEEDED') || code.includes('CAP_EXCEEDED')) {
    return 'Budget limit reached';
  }
  if (code.includes('MODEL_ARMOR') || code.includes('PROMPT_BLOCKED') || code.includes('CONTENT_BLOCKED')) {
    return 'Blocked by Model Armor';
  }
  if (
    code.includes('UPSTREAM_RATE_LIMIT') ||
    code.includes('RATE_LIMIT') ||
    code.includes('RESOURCE_EXHAUSTED')
  ) {
    return 'Provider rate limit';
  }
  if (code.includes('TIMEOUT') || code.includes('DEADLINE_EXCEEDED')) {
    return 'Provider timeout';
  }
  if (code.includes('MODEL_NOT_ALLOWED') || code.includes('POLICY') || code.includes('FORBIDDEN')) {
    return 'Denied by policy';
  }
  if (
    code.includes('FAIL_CLOSED') ||
    code.includes('REDIS_UNAVAILABLE') ||
    code.includes('BUDGET_SERVICE_UNAVAILABLE')
  ) {
    return 'Budget check unavailable';
  }
  if (httpStatus === 429) return 'Rate or budget limit';
  if (httpStatus !== null && httpStatus >= 500) return 'Provider error';
  const words = errorCode.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Unknown error';
}

interface DeepDiveGovernanceSectionProps {
  governance: DeepDiveGovernanceResponse | null;
  governanceLoading: boolean;
  governanceError: string | null;
  onRetryGovernance: () => void;
  promptSeries: SeriesState;
  sessions: readonly DeepDiveSessionRow[];
  modelNames: ReadonlyMap<string, string>;
  onOpenTrace: (traceId: string) => void;
  onFilterRepo: (repoSlug: string) => void;
}

export function DeepDiveGovernanceSection({
  governance,
  governanceLoading,
  governanceError,
  onRetryGovernance,
  promptSeries,
  sessions,
  modelNames,
  onOpenTrace,
  onFilterRepo,
}: DeepDiveGovernanceSectionProps) {
  const [cliffMetric, setCliffMetric] = useState<'requests' | 'spend'>('requests');
  const [offenderTab, setOffenderTab] = useState<'people' | 'repos' | 'sessions'>('people');
  const [matrixMetric, setMatrixMetric] = useState<'count' | 'saved'>('count');
  const [scopeActionMode, setScopeActionMode] = useState<'all' | 'interventions'>('all');

  // --- Section 3: Long-Context Cliff (4 tiers) ---
  const tiers = useMemo(() => {
    const granular = promptSeries.data?.promptLengths?.granularBuckets;
    const byId = new Map((granular ?? []).map((b) => [b.id, b]));
    return TIER_ORDER.map((t) => {
      const b = byId.get(t.id);
      return {
        id: t.id,
        label: t.shortLabel,
        requests: b?.requests ?? 0,
        costUsd: b?.costUsd ?? 0,
        surchargeUsd: b?.surchargeUsd ?? 0,
      };
    });
  }, [promptSeries.data?.promptLengths]);

  const totalTierRequests = tiers.reduce((sum, t) => sum + t.requests, 0);
  const totalSurchargeUsd =
    governance?.summary.longContextSurchargeUsd ??
    tiers.reduce((sum, t) => sum + t.surchargeUsd, 0);
  const totalLongCtxReqs =
    governance?.summary.longContextRequests ??
    tiers.slice(1).reduce((sum, t) => sum + t.requests, 0);

  const longContextSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.inputTokens > 100_000)
        .sort((a, b) => b.inputTokens - a.inputTokens)
        .slice(0, 12),
    [sessions],
  );

  const longContextRepos = useMemo(() => {
    const agg = new Map<
      string,
      { repoSlug: string; sessions: number; totalInputTokens: number; totalUsd: number; topTeam: string }
    >();
    for (const s of sessions) {
      if (!s.repoSlug || s.inputTokens <= 100_000) continue;
      const cur = agg.get(s.repoSlug) ?? {
        repoSlug: s.repoSlug,
        sessions: 0,
        totalInputTokens: 0,
        totalUsd: 0,
        topTeam: s.teamName,
      };
      cur.sessions += 1;
      cur.totalInputTokens += s.inputTokens;
      cur.totalUsd += s.totalUsd;
      agg.set(s.repoSlug, cur);
    }
    return [...agg.values()].sort((a, b) => b.totalUsd - a.totalUsd).slice(0, 10);
  }, [sessions]);

  // --- Section 4A: Model Downgrade MatrixHeatmap ---
  const downgradeMatrix = useMemo(() => {
    const transitions = governance?.downgradeTransitions ?? [];
    if (transitions.length === 0) return null;

    const reqTotals = new Map<string, { label: string; count: number; savedUsd: number }>();
    const srvTotals = new Map<string, { label: string; count: number; savedUsd: number }>();
    const pairMap = new Map<
      string,
      {
        requestedModel: string;
        servedModel: string;
        requestCount: number;
        estimatedSavingsUsd: number;
        actualUsd: number;
        uniqueUsers: number;
        scopes: Set<string>;
      }
    >();

    for (const t of transitions) {
      const reqLabel = t.requestedDisplayName || resolveModelDisplayName(t.requestedModel, modelNames);
      const srvLabel = t.servedDisplayName || resolveModelDisplayName(t.servedModel, modelNames);

      const rEntry = reqTotals.get(t.requestedModel) ?? { label: reqLabel, count: 0, savedUsd: 0 };
      rEntry.count += t.requestCount;
      rEntry.savedUsd += t.estimatedSavingsUsd;
      reqTotals.set(t.requestedModel, rEntry);

      const sEntry = srvTotals.get(t.servedModel) ?? { label: srvLabel, count: 0, savedUsd: 0 };
      sEntry.count += t.requestCount;
      sEntry.savedUsd += t.estimatedSavingsUsd;
      srvTotals.set(t.servedModel, sEntry);

      const pairKey = `${t.requestedModel}\u0000${t.servedModel}`;
      const pair = pairMap.get(pairKey) ?? {
        requestedModel: t.requestedModel,
        servedModel: t.servedModel,
        requestCount: 0,
        estimatedSavingsUsd: 0,
        actualUsd: 0,
        uniqueUsers: 0,
        scopes: new Set<string>(),
      };
      pair.requestCount += t.requestCount;
      pair.estimatedSavingsUsd += t.estimatedSavingsUsd;
      pair.actualUsd += t.actualUsd;
      pair.uniqueUsers = Math.max(pair.uniqueUsers, t.uniqueUsers);
      if (t.triggeredScope) pair.scopes.add(formatScopeLabel(t.triggeredScope));
      pairMap.set(pairKey, pair);
    }

    const rows: MatrixAxisItem[] = [...reqTotals.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 8)
      .map(([key, v]) => ({
        key,
        label: v.label,
        subtitle: v.savedUsd > 0 ? `${formatMoney(v.savedUsd)} saved` : undefined,
      }));

    const cols: MatrixAxisItem[] = [...srvTotals.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 8)
      .map(([key, v]) => ({
        key,
        label: v.label,
      }));

    const rowKeys = new Set(rows.map((r) => r.key));
    const colKeys = new Set(cols.map((c) => c.key));

    const cells: MatrixCell[] = [...pairMap.values()]
      .filter((p) => rowKeys.has(p.requestedModel) && colKeys.has(p.servedModel))
      .map((p) => ({
        rowKey: p.requestedModel,
        colKey: p.servedModel,
        value: matrixMetric === 'saved' ? p.estimatedSavingsUsd : p.requestCount,
        display:
          matrixMetric === 'saved'
            ? formatMoneyShort(p.estimatedSavingsUsd)
            : formatCount(p.requestCount),
        meta: [
          { label: 'Downgraded requests', value: formatCount(p.requestCount) },
          { label: 'Estimated saved', value: formatMoney(p.estimatedSavingsUsd) },
          { label: 'Actual spend', value: formatMoney(p.actualUsd) },
          { label: 'Unique users', value: formatCount(p.uniqueUsers) },
          ...(p.scopes.size > 0 ? [{ label: 'Triggered scope', value: [...p.scopes].join(', ') }] : []),
        ],
      }));

    return { rows, cols, cells };
  }, [governance?.downgradeTransitions, modelNames, matrixMetric]);

  // --- Section 4B: Triggered Scope × Budget Action Stacked ColumnChart ---
  const scopeActionChart = useMemo(() => {
    const raw = governance?.scopeActions ?? [];
    if (raw.length === 0) return null;

    const scopesMap = new Map<string, Map<string, number>>();
    let hasInterventions = false;
    for (const r of raw) {
      const actionKey = String(r.budgetAction).toUpperCase();
      if (actionKey !== 'ALLOW' && r.requestCount > 0) hasInterventions = true;
      const scopeKey = r.triggeredScope || 'none';
      if (!scopesMap.has(scopeKey)) scopesMap.set(scopeKey, new Map());
      const bucket = scopesMap.get(scopeKey)!;
      bucket.set(actionKey, (bucket.get(actionKey) ?? 0) + r.requestCount);
    }

    const activeActions = BUDGET_ACTION_META.filter((m) =>
      scopeActionMode === 'interventions' ? m.enforced : true,
    );

    const scopeKeys = [...scopesMap.entries()]
      .filter(([, actionMap]) =>
        activeActions.some((a) => (actionMap.get(a.action) ?? 0) > 0),
      )
      .sort((a, b) => {
        const sumA = activeActions.reduce((s, m) => s + (a[1].get(m.action) ?? 0), 0);
        const sumB = activeActions.reduce((s, m) => s + (b[1].get(m.action) ?? 0), 0);
        return sumB - sumA;
      })
      .map(([k]) => k);

    const labels = scopeKeys.map((k) => (k === 'none' ? 'Within limit' : formatScopeLabel(k)));
    const series: ColumnSeries[] = activeActions
      .map((m) => ({
        id: m.action,
        label: m.label,
        color: m.color,
        values: scopeKeys.map((k) => scopesMap.get(k)?.get(m.action) ?? 0),
      }))
      .filter((s) => s.values.some((v) => v > 0));

    return { labels, series, hasInterventions };
  }, [governance?.scopeActions, scopeActionMode]);

  const offenders = governance?.longContextOffenders ?? [];
  const errorPareto = (governance?.errorCodePareto ?? []).slice(0, 10);

  return (
    <>
      {/* Section 3: Long-Context Cliff Surcharge Analyzer */}
      <Card
        span={5}
        wide
        icon={TrendingUp}
        tone={totalSurchargeUsd > 0 ? 'warn' : 'blue'}
        title="Long-context prompt tiers"
        finding={
          totalLongCtxReqs > 0 || totalSurchargeUsd > 0
            ? `**${formatCount(totalLongCtxReqs)} ${totalLongCtxReqs === 1 ? 'request' : 'requests'}** exceeded 100k input tokens, adding **${formatMoney(totalSurchargeUsd)}** in long-context surcharges.`
            : 'No requests exceeded the long-context pricing tier in this period.'
        }
        info="Many frontier models increase token rates once a prompt exceeds 128k–272k tokens. Compare request volume against surcharge cost impact across the 4 prompt-length tiers."
        testId="costs-deep-dive-long-context-card"
      >
        {promptSeries.error ? (
          <LoadError
            what="Prompt length tiers"
            detail={promptSeries.error}
            onRetry={promptSeries.retry}
          />
        ) : !promptSeries.data ? (
          <Skeleton className="h-[260px] w-full" />
        ) : totalTierRequests === 0 ? (
          <EmptyArt
            size="sm"
            title="No prompt-length distribution yet"
            detail="4-tier prompt-length buckets (<=100k, 100k–200k, 200k–272k, >272k) appear once requests are logged."
          />
        ) : (
          <div className="flex flex-1 flex-col gap-3.5">
            <Segmented
              label="Long-context cliff metric"
              testId="costs-deep-dive-cliff-metric"
              className="self-start"
              value={cliffMetric}
              onChange={setCliffMetric}
              options={[
                { id: 'requests', label: 'Requests' },
                { id: 'spend', label: 'Spend & surcharge' },
              ]}
            />
            {cliffMetric === 'requests' ? (
              <ColumnChart
                label="Requests by prompt length tier"
                testId="costs-deep-dive-cliff-chart"
                height={196}
                format={formatCount}
                x={tiers.map((t) => t.label)}
                topLabels={(i) =>
                  tiers[i].surchargeUsd > 0
                    ? `${formatCount(tiers[i].requests)} (+${formatMoneyShort(tiers[i].surchargeUsd)})`
                    : formatCount(tiers[i].requests)
                }
                series={[
                  {
                    id: 'requests',
                    label: 'Requests',
                    color: 'var(--viz-1)',
                    values: tiers.map((t) => t.requests),
                  },
                ]}
                table={{
                  columns: [
                    { label: 'Tier' },
                    { label: 'Requests', align: 'right' },
                    { label: 'Total spend', align: 'right' },
                    { label: 'Surcharge', align: 'right' },
                  ],
                  rows: tiers.map((t) => [
                    t.label,
                    formatCount(t.requests),
                    formatMoney(t.costUsd),
                    formatMoney(t.surchargeUsd),
                  ]),
                }}
              />
            ) : (
              <ColumnChart
                label="Base spend and long-context surcharge by prompt tier"
                testId="costs-deep-dive-cliff-chart"
                height={196}
                stacked
                x={tiers.map((t) => t.label)}
                series={[
                  {
                    id: 'base',
                    label: 'Base spend',
                    color: 'var(--viz-1)',
                    values: tiers.map((t) => Math.max(0, t.costUsd - t.surchargeUsd)),
                  },
                  {
                    id: 'surcharge',
                    label: 'Long-context surcharge',
                    color: 'var(--hot-fill)',
                    values: tiers.map((t) => t.surchargeUsd),
                  },
                ]}
                header={
                  <Legend
                    items={[
                      { label: 'Base spend', color: 'var(--viz-1)' },
                      { label: 'Long-context surcharge', color: 'var(--hot-fill)' },
                    ]}
                  />
                }
                table={{
                  columns: [
                    { label: 'Tier' },
                    { label: 'Base spend', align: 'right' },
                    { label: 'Surcharge', align: 'right' },
                    { label: 'Requests', align: 'right' },
                  ],
                  rows: tiers.map((t) => [
                    t.label,
                    formatMoney(Math.max(0, t.costUsd - t.surchargeUsd)),
                    formatMoney(t.surchargeUsd),
                    formatCount(t.requests),
                  ]),
                }}
              />
            )}

            <dl className="grid grid-cols-2 gap-2.5 2xl:grid-cols-4">
              {tiers.map((t) => (
                <div key={t.id} className="rounded-xl bg-well/60 px-3 py-2">
                  <dt className="text-caption whitespace-nowrap text-mid">{t.label}</dt>
                  <dd className="mt-0.5 font-mono-tabular text-small font-semibold text-ink">
                    {formatCount(t.requests)}
                  </dd>
                  <dd className="font-mono-tabular text-caption whitespace-nowrap text-muted">
                    {t.surchargeUsd > 0 ? `+${formatMoney(t.surchargeUsd)} surcharge` : formatMoney(t.costUsd)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </Card>

      <Card
        span={7}
        wide
        flush
        icon={Layers}
        title="Top long-context usage"
        info="Users, teams, repositories, and sessions generating the highest >100k, >200k, and >272k input token volume."
        action={
          <Segmented
            label="Long-context usage view"
            testId="costs-deep-dive-offenders-tab"
            value={offenderTab}
            onChange={setOffenderTab}
            options={[
              { id: 'people', label: 'Users', count: offenders.length },
              { id: 'repos', label: 'Repos', count: longContextRepos.length },
              { id: 'sessions', label: 'Sessions', count: longContextSessions.length },
            ]}
          />
        }
        testId="costs-deep-dive-offenders-card"
      >
        {governanceError ? (
          <div className="px-[18px] pb-4">
            <LoadError what="Long-context usage" detail={governanceError} onRetry={onRetryGovernance} />
          </div>
        ) : governanceLoading && !governance ? (
          <div className="px-[18px] pb-[18px]">
            <Skeleton className="h-[260px] w-full" />
          </div>
        ) : offenderTab === 'people' ? (
          offenders.length === 0 ? (
            <EmptyArt size="sm" title="No >100k prompt usage in this period" />
          ) : (
            <Table
              bare
              label="Top long-context users and teams"
              minWidth={460}
              className="[&_td]:px-2! [&_th]:px-2! [&_tr>:first-child]:pl-3.5! [&_tr>:last-child]:pr-3.5!"
            >
              <thead>
                <tr>
                  <Th>User</Th>
                  <Th align="right" title="Requests over 100k input tokens">
                    &gt;100k
                  </Th>
                  <Th align="right" title="Maximum input tokens">
                    Max
                  </Th>
                  <Th align="right">Surcharge</Th>
                  <Th className="max-[1379px]:hidden">Model</Th>
                </tr>
              </thead>
              <tbody>
                {offenders.slice(0, 10).map((row) => {
                  const modelLabel = resolveModelDisplayName(row.topModel, modelNames);
                  return (
                    <tr
                      key={row.userId}
                      onClick={row.sampleTraceId ? () => onOpenTrace(row.sampleTraceId!) : undefined}
                      className={row.sampleTraceId ? 'cursor-pointer' : undefined}
                    >
                      <td>
                        <div className="flex items-center gap-2">
                          <Face name={row.displayName || row.userEmail} />
                          <div className="min-w-0">
                            <p className="max-w-[195px] truncate font-medium text-ink min-[1400px]:max-w-[175px]" title={row.userEmail}>
                              {row.displayName || row.userEmail}
                            </p>
                            <p
                              title={`${row.teamName} · ${row.buName}`}
                              className="max-w-[195px] truncate text-caption text-muted min-[1400px]:max-w-[175px]"
                            >
                              {row.teamName}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className="text-right font-mono-tabular whitespace-nowrap">
                        <span className="font-semibold text-ink">{formatCount(row.longContextRequests)}</span>
                        {row.over200kRequests > 0 || row.over272kRequests > 0 ? (
                          <span className="block text-caption text-warn">
                            {row.over272kRequests > 0
                              ? `${formatCount(row.over272kRequests)} >272k`
                              : `${formatCount(row.over200kRequests)} >200k`}
                          </span>
                        ) : null}
                      </td>
                      <td className="text-right font-mono-tabular whitespace-nowrap text-mid">
                        {formatTokenCount(row.maxInputTokens)}
                        <span className="block text-caption text-muted">
                          avg {formatTokenCount(row.avgInputTokens)}
                        </span>
                      </td>
                      <td className="text-right font-mono-tabular whitespace-nowrap">
                        <span className="font-semibold text-hot">
                          {formatMoney(row.estimatedSurchargeUsd)}
                        </span>
                        <span className="block text-caption text-muted">
                          of {formatMoney(row.totalUsd)}
                        </span>
                      </td>
                      <td className="max-[1379px]:hidden">
                        <div className="flex items-center gap-1.5">
                          <VendorMark provider={inferVendorFromModel(row.topModel)} size={18} />
                          <span className="max-w-[122px] truncate text-ink" title={modelLabel}>
                            {modelLabel}
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )
        ) : offenderTab === 'repos' ? (
          longContextRepos.length === 0 ? (
            <EmptyArt size="sm" title="No long-context repositories found" />
          ) : (
            <Table
              bare
              label="Top long-context repositories"
              minWidth={460}
              className="[&_td]:px-2! [&_th]:px-2! [&_tr>:first-child]:pl-3.5! [&_tr>:last-child]:pr-3.5!"
            >
              <thead>
                <tr>
                  <Th>Repository</Th>
                  <Th>Team</Th>
                  <Th align="right">Sessions</Th>
                  <Th align="right">Input tokens</Th>
                  <Th align="right">Spend</Th>
                </tr>
              </thead>
              <tbody>
                {longContextRepos.map((repo) => (
                  <tr
                    key={repo.repoSlug}
                    onClick={() => onFilterRepo(repo.repoSlug)}
                    className="cursor-pointer"
                  >
                    <td className="max-w-[180px] truncate font-code font-medium text-plot" title={repo.repoSlug}>
                      {repo.repoSlug}
                    </td>
                    <td className="max-w-[140px] truncate text-mid" title={repo.topTeam}>
                      {repo.topTeam}
                    </td>
                    <td className="text-right font-mono-tabular">{formatCount(repo.sessions)}</td>
                    <td className="text-right font-mono-tabular text-mid">
                      {formatTokenCount(repo.totalInputTokens)}
                    </td>
                    <td className="text-right font-mono-tabular font-semibold text-secondary-ink">
                      {formatMoney(repo.totalUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )
        ) : longContextSessions.length === 0 ? (
          <EmptyArt size="sm" title="No long-context sessions in this period" />
        ) : (
          <Table
            bare
            label="Top long-context sessions"
            minWidth={460}
            className="[&_td]:px-2! [&_th]:px-2! [&_tr>:first-child]:pl-3.5! [&_tr>:last-child]:pr-3.5!"
          >
            <thead>
              <tr>
                <Th>User and repo</Th>
                <Th align="right">Turns</Th>
                <Th align="right">Input tokens</Th>
                <Th align="right">Spend</Th>
                <Th align="right">Trace</Th>
              </tr>
            </thead>
            <tbody>
              {longContextSessions.map((s) => (
                <tr
                  key={s.conversationId}
                  onClick={s.sampleTraceId ? () => onOpenTrace(s.sampleTraceId!) : undefined}
                  className={s.sampleTraceId ? 'cursor-pointer' : undefined}
                >
                  <td>
                    <p className="max-w-[180px] truncate font-medium text-ink">{s.displayName || s.userEmail}</p>
                    <p className="max-w-[180px] truncate font-code text-caption text-muted">
                      {s.repoSlug || s.teamName}
                    </p>
                  </td>
                  <td className="text-right font-mono-tabular">{formatCount(s.turnsCount)}</td>
                  <td className="text-right font-mono-tabular font-medium text-warn">
                    {formatTokenCount(s.inputTokens)}
                  </td>
                  <td className="text-right font-mono-tabular font-semibold text-secondary-ink">
                    {formatMoney(s.totalUsd)}
                  </td>
                  <td className="text-right whitespace-nowrap">
                    {s.sampleTraceId ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenTrace(s.sampleTraceId!);
                        }}
                        className="ledger-btn-secondary ledger-btn-sm px-2!"
                      >
                        Trace
                      </button>
                    ) : (
                      <span className="text-caption text-muted">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Section 4A: Model Downgrade & Reroute Matrix */}
      <Card
        span={12}
        wide
        icon={ArrowRightLeft}
        title="Model downgrade matrix"
        finding={
          governance && governance.summary.downgradeCount > 0
            ? `**${formatCount(governance.summary.downgradeCount)} ${governance.summary.downgradeCount === 1 ? 'request' : 'requests'}** (${formatShare(governance.summary.downgradeRatePct)}) routed to fallback models, saving **${formatMoney(governance.summary.estimatedDowngradeSavingsUsd)}**.`
            : null
        }
        info="Rows show the originally requested model; columns show the model served after auto-downgrade or routing policy."
        action={
          downgradeMatrix ? (
            <Segmented
              label="Downgrade matrix metric"
              testId="costs-deep-dive-matrix-metric"
              value={matrixMetric}
              onChange={setMatrixMetric}
              options={[
                { id: 'count', label: 'Requests' },
                { id: 'saved', label: 'Savings' },
              ]}
            />
          ) : undefined
        }
        testId="costs-deep-dive-downgrade-matrix-card"
      >
        {governanceError ? (
          <LoadError what="Model downgrade matrix" detail={governanceError} onRetry={onRetryGovernance} />
        ) : governanceLoading && !governance ? (
          <Skeleton className="h-[240px] w-full" />
        ) : !downgradeMatrix ? (
          <EmptyArt
            size="sm"
            title="No model downgrades in this period"
            detail="When budget policies reroute requests to a lower-cost model, transitions and savings appear here."
          />
        ) : (
          <MatrixHeatmap
            label="Requested model to served model downgrade matrix"
            testId="costs-deep-dive-downgrade-matrix"
            rows={downgradeMatrix.rows}
            cols={downgradeMatrix.cols}
            cells={downgradeMatrix.cells}
            tone="cobalt"
            format={matrixMetric === 'saved' ? formatMoney : formatCount}
            cellFormat={matrixMetric === 'saved' ? formatMoneyShort : formatCount}
            valueLabel={matrixMetric === 'saved' ? 'Estimated saved' : 'Downgraded requests'}
            showRowSummary
            showColSummary
            rowSummaryLabel="Total"
            colSummaryLabel="Total"
          />
        )}
      </Card>

      {/* Section 4B: Triggered Scope x Budget Action */}
      <Card
        span={7}
        wide
        icon={ShieldAlert}
        title="Policy actions by triggered scope"
        finding={
          governance && governance.summary.totalRequests > 0
            ? `**${formatCount(governance.summary.downgradeCount)} downgraded** and **${formatCount(governance.summary.blockCount)} blocked** across **${formatCount(governance.summary.totalRequests)} evaluated requests**.`
            : null
        }
        info="Budget enforcement actions grouped by the budget level that triggered them, including monitor-only evaluations."
        action={
          scopeActionChart?.hasInterventions ? (
            <Segmented
              label="Policy actions filter"
              testId="costs-deep-dive-scope-actions-mode"
              value={scopeActionMode}
              onChange={setScopeActionMode}
              options={[
                { id: 'all', label: 'All actions' },
                { id: 'interventions', label: 'Interventions only' },
              ]}
            />
          ) : undefined
        }
        testId="costs-deep-dive-scope-actions-card"
      >
        {governanceError ? (
          <LoadError what="Policy actions by scope" detail={governanceError} onRetry={onRetryGovernance} />
        ) : governanceLoading && !governance ? (
          <Skeleton className="h-[240px] w-full" />
        ) : !scopeActionChart || scopeActionChart.series.length === 0 ? (
          <EmptyArt
            size="sm"
            title={
              scopeActionMode === 'interventions'
                ? 'No downgrades or blocks in this period'
                : 'No policy decisions recorded yet'
            }
          />
        ) : (
          <ColumnChart
            label="Budget actions by triggered scope"
            testId="costs-deep-dive-scope-actions-chart"
            height={236}
            stacked
            format={formatCount}
            x={scopeActionChart.labels}
            series={scopeActionChart.series}
            header={
              <Legend
                items={scopeActionChart.series.map((s) => ({
                  label: s.label,
                  color: s.color,
                  display: formatCount(s.values.reduce((a, b) => a + b, 0)),
                }))}
              />
            }
            table={{
              columns: ['Scope', ...scopeActionChart.series.map((s) => s.label)],
              rows: scopeActionChart.labels.map((lbl, i) => [
                lbl,
                ...scopeActionChart.series.map((s) => formatCount(s.values[i])),
              ]),
            }}
          />
        )}
      </Card>

      {/* Section 4C: Error Code Pareto BarList */}
      <Card
        span={5}
        wide
        icon={AlertOctagon}
        tone={errorPareto.length > 0 ? 'bad' : 'blue'}
        title="Top error causes"
        finding={
          governance && governance.summary.errorCount > 0
            ? `**${formatCount(governance.summary.errorCount)} failed or blocked ${governance.summary.errorCount === 1 ? 'request' : 'requests'}** ranked by root cause.`
            : null
        }
        info="Most frequent policy denials and provider errors ranked by count, share, and cumulative share."
        testId="costs-deep-dive-error-pareto-card"
      >
        {governanceError ? (
          <LoadError what="Top error causes" detail={governanceError} onRetry={onRetryGovernance} />
        ) : governanceLoading && !governance ? (
          <Skeleton className="h-[240px] w-full" />
        ) : errorPareto.length === 0 ? (
          <EmptyArt
            size="sm"
            title="No errors recorded in this period"
            detail="Policy denials and provider errors appear here ranked by frequency."
          />
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-caption text-muted">
              <span>Error reason</span>
              <span>Count · Share · Cumulative</span>
            </div>
            <BarList
              label="Error causes ranked by frequency"
              items={errorPareto.map((row) => {
                const reasonLabel = formatErrorCauseLabel(row.errorCode, row.httpStatus);
                const modelHint = row.topModel
                  ? ` · ${resolveModelDisplayName(row.topModel, modelNames)}`
                  : '';
                const isSevere =
                  (row.httpStatus !== null && (row.httpStatus >= 500 || row.httpStatus === 429)) ||
                  /BLOCK|STOP|EXCEEDED/i.test(row.errorCode);
                return {
                  id: `${row.errorCode}-${row.httpStatus ?? 'na'}`,
                  label: `${reasonLabel}${modelHint}`,
                  value: row.count,
                  display: `${formatCount(row.count)} (${formatShare(row.sharePct)})`,
                  right: `${Math.round(row.cumulativePct)}%`,
                  color: isSevere ? 'var(--bad-fill)' : 'var(--warn-fill)',
                };
              })}
            />
            {errorPareto.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-2.5 text-caption text-muted">
                <Chip tone="plain">
                  Top {errorPareto.length} {errorPareto.length === 1 ? 'cause' : 'causes'}
                </Chip>
                <span>
                  {errorPareto.length === 1 ? 'Covers' : 'Cover'}{' '}
                  {formatShare(errorPareto[errorPareto.length - 1]?.cumulativePct ?? 0)} of all errors
                </span>
              </div>
            ) : null}
          </div>
        )}
      </Card>
    </>
  );
}

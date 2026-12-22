import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BillingPeriodClosure,
  ChargebackReportResponse,
  CommitmentType,
  CostCenterBvaRow,
  DisplayCurrency,
  FinOpsDigestPayload,
  HierarchyTreeResponse,
  ModelCatalogEntry,
  ScopeType,
  UsageTimeRange,
} from '@agy/shared';
import {
  AlertCircle,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  Copy,
  FileSpreadsheet,
  Layers,
  Lock,
  Percent,
  Plus,
  Scale,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  TrendingDown,
  Unlock,
  Wallet,
  X,
} from 'lucide-react';
import {
  buildFocusExportCsvUrl,
  createCommitment,
  createRateCard,
  deleteCommitment,
  listCommitments,
  listPeriodLocks,
  listRateCards,
  rebalanceBudget,
  sendFinOpsDigest,
  upsertPeriodLock,
  type EnrichedRateCardEntry,
  type ListCommitmentsResponse,
  type RebalanceBudgetResponse,
} from '../../api/client';
import { cn } from '../../utils/cn';
import {
  formatCurrency,
  formatDisplayCurrency,
  formatModelRate,
  formatPercent,
  formatUsdSubtitle,
  pluralize,
} from '../../utils/format';
import { DownloadIcon } from '../icons/ShadcnIcons';
import {
  PrelineEmptyState,
  SegmentedMicroMeter,
} from '../preline/PrelinePrimitives';
import { StatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';

interface ChargebackFocusTabProps {
  report: ChargebackReportResponse;
  digest: FinOpsDigestPayload | null;
  range: UsageTimeRange;
  month: string | null;
  source: 'all' | 'custom_logs' | 'litellm' | 'antigravity_direct';
  provider: string;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  canSendDigest: boolean;
  canEditPolicy: boolean;
  isOrgAdmin?: boolean;
  tree?: HierarchyTreeResponse | null;
  models?: ModelCatalogEntry[];
  onOpenScopePolicy: (scopeType: ScopeType, scopeId: string) => void;
  onOpenSettings: () => void;
  onChargebackRefresh?: () => void;
}

const COMMITMENT_TYPE_LABELS: Record<CommitmentType, string> = {
  gcp_cud: 'GCP CUD',
  provisioned_throughput_gsu: 'Provisioned GSU',
  enterprise_commit: 'Enterprise Commit',
};

/** Takes the place of an amount when there was nothing to measure. */
function NoDataValue() {
  return (
    <p className="mt-2.5 text-[18px] leading-[30px] font-semibold text-mid" data-testid="no-data-value">
      No data yet
    </p>
  );
}

function describeAllocationHealth(
  row: CostCenterBvaRow,
  hasSpend: boolean,
): { label: string; chipClass: string; dotClass: string } {
  const neutral = { chipClass: 'border-line bg-well text-mid', dotClass: 'bg-previous' };
  if (!hasSpend) return { label: 'No data yet', ...neutral };
  if (row.utilizationPct === null) return { label: 'No cap', ...neutral };
  switch (row.allocationHealth) {
    case 'constrained':
      return {
        label: 'Constrained',
        chipClass: 'border-status-blocked-border bg-status-blocked-bg text-status-blocked',
        dotClass: 'bg-status-blocked',
      };
    case 'under_utilized':
      return {
        label: 'Under-utilized',
        chipClass: 'border-status-alert-border bg-status-alert-bg text-status-alert',
        dotClass: 'bg-status-alert',
      };
    case 'balanced':
      return {
        label: 'Balanced',
        chipClass: 'border-status-healthy-border bg-positive-soft text-positive',
        dotClass: 'bg-positive',
      };
  }
}

export function ChargebackFocusTab({
  report,
  digest,
  range,
  month,
  source,
  provider,
  displayCurrency,
  exchangeRateToUsd,
  canSendDigest,
  canEditPolicy,
  isOrgAdmin = false,
  tree = null,
  models = [],
  onOpenScopePolicy,
  onOpenSettings,
  onChargebackRefresh,
}: ChargebackFocusTabProps) {
  const { pushToast } = useToast();
  const [exportingFocus, setExportingFocus] = useState(false);
  const [digestTarget, setDigestTarget] = useState<'all' | 'slack' | 'teams'>('all');
  const [sendingDigest, setSendingDigest] = useState(false);

  // Wave 3: Period Close Lock, Commitments & Rate Cards state
  const activeBillingMonth = month || report.billingPeriodStart.slice(0, 7);
  // The report names the first moment after the period, as FOCUS files do.
  const lastBilledDay = new Date(Date.parse(report.billingPeriodEnd) - 1).toISOString().slice(0, 10);
  const [periodLocks, setPeriodLocks] = useState<BillingPeriodClosure[]>([]);
  const [togglingLock, setTogglingLock] = useState(false);
  const [copiedChecksum, setCopiedChecksum] = useState(false);

  const [commitmentsData, setCommitmentsData] = useState<ListCommitmentsResponse | null>(null);
  const [rateCards, setRateCards] = useState<EnrichedRateCardEntry[]>([]);
  const [loadingAdvanced, setLoadingAdvanced] = useState(false);

  // Add Commitment inline form state
  const [addCommitOpen, setAddCommitOpen] = useState(false);
  const [commitName, setCommitName] = useState('');
  const [commitProvider, setCommitProvider] = useState('google');
  const [commitType, setCommitType] = useState<CommitmentType>('gcp_cud');
  const [commitFamily, setCommitFamily] = useState('gemini');
  const [commitMonthlyUsd, setCommitMonthlyUsd] = useState('5000');
  const [commitDiscountPct, setCommitDiscountPct] = useState('20');
  const [commitEffectiveFrom, setCommitEffectiveFrom] = useState(
    () => `${new Date().toISOString().slice(0, 7)}-01`,
  );
  const [savingCommit, setSavingCommit] = useState(false);
  const [deletingCommitId, setDeletingCommitId] = useState<string | null>(null);

  // Add Rate Card inline form state
  const [addRateOpen, setAddRateOpen] = useState(false);
  const [rcModelId, setRcModelId] = useState('');
  const [rcEffectiveFrom, setRcEffectiveFrom] = useState(() => new Date().toISOString().slice(0, 10));
  const [rcDiscountPct, setRcDiscountPct] = useState('15');
  const [rcInputUsd, setRcInputUsd] = useState('1.50');
  const [rcOutputUsd, setRcOutputUsd] = useState('7.50');
  const [rcCategory, setRcCategory] = useState('Committed');
  const [rcNote, setRcNote] = useState('');
  const [savingRateCard, setSavingRateCard] = useState(false);

  // Rebalance Budget Modal state
  const [rebalanceOpen, setRebalanceOpen] = useState(false);
  const [rebalanceLevel, setRebalanceLevel] = useState<'bu' | 'team'>('bu');
  const [fromScopeId, setFromScopeId] = useState('');
  const [toScopeId, setToScopeId] = useState('');
  const [rebalanceAmount, setRebalanceAmount] = useState('500');
  const [rebalanceReason, setRebalanceReason] = useState(
    'Rebalance stranded budget headroom to constrained team',
  );
  const [rebalancePreview, setRebalancePreview] = useState<RebalanceBudgetResponse | null>(null);
  const [rebalancePreviewing, setRebalancePreviewing] = useState(false);
  const [rebalanceApplying, setRebalanceApplying] = useState(false);
  const [rebalanceError, setRebalanceError] = useState<string | null>(null);

  const loadAdvancedFinOps = useCallback(async () => {
    setLoadingAdvanced(true);
    try {
      const [locks, commits, cards] = await Promise.all([
        listPeriodLocks().catch(() => []),
        listCommitments().catch(() => null),
        listRateCards().catch(() => []),
      ]);
      setPeriodLocks(locks);
      setCommitmentsData(commits);
      setRateCards(cards);
    } finally {
      setLoadingAdvanced(false);
    }
  }, []);

  useEffect(() => {
    void loadAdvancedFinOps();
  }, [loadAdvancedFinOps, activeBillingMonth]);

  const currentLock = useMemo(
    () => periodLocks.find((p) => p.billingMonth === activeBillingMonth) ?? null,
    [periodLocks, activeBillingMonth],
  );
  const isPeriodLocked = currentLock?.status === 'locked';

  const rebalanceBuOptions = useMemo(
    () =>
      (tree?.organizations?.[0]?.businessUnits ?? []).filter(
        (b) => b.active && !b.policy.monthlyUncapped,
      ),
    [tree],
  );

  const rebalanceTeamOptions = useMemo(
    () =>
      (tree?.organizations?.[0]?.businessUnits ?? []).flatMap((b) =>
        b.teams
          .filter((t) => t.active && !t.policy.monthlyUncapped)
          .map((t) => ({
            id: t.teamId,
            label: `${b.name} / ${t.name}`,
            limitUsd: t.policy.monthlyUsdLimit,
            spendUsd: t.monthlySpendUsd,
          })),
      ),
    [tree],
  );

  const activeRebalanceOptions = useMemo(
    () =>
      rebalanceLevel === 'bu'
        ? rebalanceBuOptions.map((b) => ({
            id: b.buId,
            label: b.name,
            limitUsd: b.policy.monthlyUsdLimit,
            spendUsd: b.monthlySpendUsd,
          }))
        : rebalanceTeamOptions,
    [rebalanceLevel, rebalanceBuOptions, rebalanceTeamOptions],
  );

  useEffect(() => {
    if (!rebalanceOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !rebalanceApplying && !rebalancePreviewing) {
        setRebalanceOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [rebalanceOpen, rebalanceApplying, rebalancePreviewing]);

  function openRebalanceModal() {
    setRebalanceError(null);
    setRebalancePreview(null);
    const useBu = rebalanceBuOptions.length >= 2;
    setRebalanceLevel(useBu ? 'bu' : 'team');
    const opts = useBu
      ? rebalanceBuOptions.map((b) => ({
          id: b.buId,
          headroom: Math.max(0, b.policy.monthlyUsdLimit - b.monthlySpendUsd),
          utilPct: b.utilizationPct,
        }))
      : rebalanceTeamOptions.map((t) => ({
          id: t.id,
          headroom: Math.max(0, t.limitUsd - t.spendUsd),
          utilPct: t.limitUsd > 0 ? (t.spendUsd / t.limitUsd) * 100 : 0,
        }));
    const sortedByHeadroom = [...opts].sort((a, b) => b.headroom - a.headroom);
    const sortedByUtil = [...opts].sort((a, b) => b.utilPct - a.utilPct);
    const defaultFrom = sortedByHeadroom[0]?.id ?? '';
    const defaultTo =
      sortedByUtil.find((o) => o.id !== defaultFrom)?.id ?? sortedByHeadroom[1]?.id ?? '';
    setFromScopeId(defaultFrom);
    setToScopeId(defaultTo);
    const suggestedAmt = Math.max(
      50,
      Math.min(500, Math.floor((sortedByHeadroom[0]?.headroom ?? 500) / 4 / 50) * 50 || 100),
    );
    setRebalanceAmount(String(suggestedAmt));
    setRebalanceOpen(true);
  }

  async function handleTogglePeriodLock() {
    if (!isOrgAdmin) return;
    setTogglingLock(true);
    try {
      const nextStatus = isPeriodLocked ? 'open' : 'locked';
      const saved = await upsertPeriodLock({
        billingMonth: activeBillingMonth,
        status: nextStatus,
        ...(displayCurrency ? { frozenCurrency: displayCurrency } : {}),
        ...(exchangeRateToUsd ? { frozenFxRate: exchangeRateToUsd } : {}),
      });
      setPeriodLocks((prev) => {
        const others = prev.filter((p) => p.billingMonth !== saved.billingMonth);
        return [saved, ...others];
      });
      pushToast({
        variant: 'success',
        title:
          nextStatus === 'locked'
            ? `Billing period ${activeBillingMonth} locked`
            : `Billing period ${activeBillingMonth} unlocked`,
        description:
          nextStatus === 'locked' && saved.exportSha256
            ? `FX frozen at ${saved.frozenCurrency} (${saved.frozenFxRate}) · SHA-256 ${saved.exportSha256.slice(0, 12)}…`
            : 'Period reopened for adjustments.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Period lock update failed',
        description: err instanceof Error ? err.message : 'Unable to update billing period lock',
      });
    } finally {
      setTogglingLock(false);
    }
  }

  async function handleCreateCommitment(e: React.FormEvent) {
    e.preventDefault();
    const monthlyUsd = Number(commitMonthlyUsd);
    const discountPct = Number(commitDiscountPct);
    if (!commitName.trim() || !Number.isFinite(monthlyUsd) || monthlyUsd <= 0) {
      pushToast({ variant: 'warning', title: 'Enter a commitment name and positive monthly USD' });
      return;
    }
    setSavingCommit(true);
    try {
      await createCommitment({
        name: commitName.trim(),
        provider: commitProvider,
        commitmentType: commitType,
        modelFamily: commitFamily.trim() || null,
        monthlyCommitmentUsd: monthlyUsd,
        discountPct: Number.isFinite(discountPct) ? Math.max(0, Math.min(100, discountPct)) : 0,
        effectiveFrom: commitEffectiveFrom,
        status: 'active',
      });
      setAddCommitOpen(false);
      setCommitName('');
      pushToast({ variant: 'success', title: 'Commitment pool created' });
      await loadAdvancedFinOps();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Create commitment failed',
        description: err instanceof Error ? err.message : 'Unable to save commitment pool',
      });
    } finally {
      setSavingCommit(false);
    }
  }

  async function handleDeleteCommitment(commitmentId: string) {
    setDeletingCommitId(commitmentId);
    try {
      await deleteCommitment(commitmentId);
      pushToast({ variant: 'info', title: 'Commitment pool removed' });
      await loadAdvancedFinOps();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Delete failed',
        description: err instanceof Error ? err.message : 'Unable to delete commitment pool',
      });
    } finally {
      setDeletingCommitId(null);
    }
  }

  function handleSelectRateCardModel(modelId: string) {
    setRcModelId(modelId);
    const entry = models.find((m) => m.modelId === modelId);
    if (entry) {
      const disc = Math.max(0, Math.min(100, Number(rcDiscountPct) || 0)) / 100;
      setRcInputUsd((entry.inputUsdPer1m * (1 - disc)).toFixed(4).replace(/\.?0+$/, ''));
      setRcOutputUsd((entry.outputUsdPer1m * (1 - disc)).toFixed(4).replace(/\.?0+$/, ''));
    }
  }

  async function handleCreateRateCard(e: React.FormEvent) {
    e.preventDefault();
    const targetModelId = rcModelId || models[0]?.modelId || 'gemini-4-hydrogen';
    const inRate = Number(rcInputUsd);
    const outRate = Number(rcOutputUsd);
    const disc = Number(rcDiscountPct);
    if (!Number.isFinite(inRate) || !Number.isFinite(outRate) || inRate < 0 || outRate < 0) {
      pushToast({ variant: 'warning', title: 'Enter valid non-negative USD/1M token rates' });
      return;
    }
    setSavingRateCard(true);
    try {
      await createRateCard({
        modelId: targetModelId,
        effectiveFrom: rcEffectiveFrom,
        inputUsdPer1m: inRate,
        outputUsdPer1m: outRate,
        contractedDiscountPct: Number.isFinite(disc) ? Math.max(0, Math.min(100, disc)) : 0,
        pricingCategory: rcCategory.trim() || 'Committed',
        note: rcNote.trim() || null,
      });
      setAddRateOpen(false);
      setRcNote('');
      pushToast({
        variant: 'success',
        title: `Rate card saved for ${targetModelId}`,
        description: `Effective ${rcEffectiveFrom} (${rcDiscountPct}% discount).`,
      });
      await loadAdvancedFinOps();
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Save rate card failed',
        description: err instanceof Error ? err.message : 'Unable to create rate card entry',
      });
    } finally {
      setSavingRateCard(false);
    }
  }

  async function handleRebalanceDryRun() {
    setRebalanceError(null);
    const amt = Number(rebalanceAmount);
    if (!fromScopeId || !toScopeId || fromScopeId === toScopeId) {
      setRebalanceError('Choose two different scopes for source and destination.');
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      setRebalanceError('Enter a positive USD transfer amount.');
      return;
    }
    if (rebalanceReason.trim().length < 3) {
      setRebalanceError('Provide a brief audit reason (at least 3 characters).');
      return;
    }
    setRebalancePreviewing(true);
    try {
      const preview = await rebalanceBudget({
        fromScopeType: rebalanceLevel,
        fromScopeId,
        toScopeType: rebalanceLevel,
        toScopeId,
        amountUsd: amt,
        reason: rebalanceReason.trim(),
        dryRun: true,
      });
      setRebalancePreview(preview);
    } catch (err) {
      setRebalancePreview(null);
      setRebalanceError(err instanceof Error ? err.message : 'Rebalance dry-run failed');
    } finally {
      setRebalancePreviewing(false);
    }
  }

  async function handleRebalanceApply() {
    if (!rebalancePreview) return;
    setRebalanceError(null);
    setRebalanceApplying(true);
    try {
      const applied = await rebalanceBudget({
        fromScopeType: rebalancePreview.from.scopeType,
        fromScopeId: rebalancePreview.from.scopeId,
        toScopeType: rebalancePreview.to.scopeType,
        toScopeId: rebalancePreview.to.scopeId,
        amountUsd: rebalancePreview.amountUsd,
        reason: rebalancePreview.reason,
        dryRun: false,
      });
      pushToast({
        variant: 'success',
        title: `Rebalanced ${fmtMoney(applied.amountUsd, 0)}`,
        description: `${applied.from.scopeName} → ${applied.to.scopeName}. Both caps are updated.`,
      });
      setRebalanceOpen(false);
      setRebalancePreview(null);
      onChargebackRefresh?.();
    } catch (err) {
      setRebalanceError(err instanceof Error ? err.message : 'Budget rebalance failed');
    } finally {
      setRebalanceApplying(false);
    }
  }

  const fmtMoney = (usd: number, decimals?: number) =>
    formatDisplayCurrency(usd, {
      currency: displayCurrency,
      rate: exchangeRateToUsd,
      decimals,
    });
  const isUsd = !displayCurrency || displayCurrency === 'USD';

  const { summary, costCenterRows, focusPreview } = report;
  // Before the first spend of a period, budget comparisons would read as "well under budget".
  const hasSpend =
    summary.totalActualSpendUsd > 0 || costCenterRows.some((row) => row.activeUsers > 0);
  // The API leaves the seat comparison empty until an admin has entered the real seat price.
  const showSeatComparison =
    hasSpend && costCenterRows.some((row) => typeof row.paygVsSeatsSavingsUsd === 'number');
  const effectiveCalendarRange: UsageTimeRange =
    month ? 'mtd' : range === 'last_month' ? 'last_month' : 'mtd';
  const wasRollingRange = !month && range !== 'mtd' && range !== 'last_month';
  const effectiveCbScopeType: 'org' | 'bu' | 'team' =
    report.scope.scopeType === 'team'
      ? 'team'
      : report.scope.scopeType === 'bu'
        ? 'bu'
        : 'org';

  async function handleDownloadFocusCsv() {
    setExportingFocus(true);
    try {
      const url = buildFocusExportCsvUrl({
        scopeType: effectiveCbScopeType,
        scopeId: report.scope.scopeId,
        range: effectiveCalendarRange,
        month: month || undefined,
        source,
        provider,
      });
      const res = await fetch(url, { credentials: 'include' });
      if (!res.ok) throw new Error(`FOCUS 1.2 export failed (${res.status})`);
      const csv = await res.text();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = `agy-focus-1.2-${report.scope.scopeType}-${month || range}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(dlUrl);
      pushToast({
        variant: 'success',
        title: 'FOCUS 1.2 CSV downloaded',
        description: `${summary.totalFocusRows.toLocaleString('en-US')} normalized FinOps Foundation FOCUS 1.2 rows exported.`,
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'FOCUS export failed',
        description: err instanceof Error ? err.message : 'Unable to export FOCUS 1.2 CSV',
      });
    } finally {
      setExportingFocus(false);
    }
  }

  async function handleSendDigest() {
    setSendingDigest(true);
    try {
      const res = await sendFinOpsDigest({
        target: digestTarget,
        scopeType: effectiveCbScopeType,
        scopeId: report.scope.scopeId,
        range: effectiveCalendarRange,
        month: month || undefined,
      });
      pushToast({
        variant: res.ok ? 'success' : 'warning',
        title: res.ok ? 'Executive FinOps Digest sent' : 'Partial digest delivery',
        description: res.deliveries.map((d) => `${d.channel}: ${d.message}`).join(' · '),
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Digest delivery failed',
        description: err instanceof Error ? err.message : 'Configure Slack or Teams webhook first',
      });
    } finally {
      setSendingDigest(false);
    }
  }

  const webhookReady = Boolean(digest?.slackConfigured || digest?.teamsConfigured);

  return (
    <div className="space-y-5" data-testid="chargeback-focus-tab">
      {/* Band 1: 4 Preline v5 Finance / Budget-vs-Actuals KPIs */}
      <section
        aria-label="Budget versus actuals summary"
        className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
      >
        <article className="preline-card flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Effective budget pool
            </span>
            <span className="grid size-7 place-items-center rounded-lg bg-well text-muted">
              <Wallet className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
          <p
            title={formatUsdSubtitle(summary.totalEffectiveBudgetUsd, 0) ?? undefined}
            className="mt-2.5 text-[24px] leading-tight font-semibold tracking-tight text-ink tabular-nums-strict"
          >
            {fmtMoney(summary.totalEffectiveBudgetUsd, 0)}
          </p>
          <p className="mt-2 text-xs text-muted tabular-nums-strict">
            Base {fmtMoney(summary.totalAllocatedBudgetUsd, 0)} +{' '}
            {fmtMoney(summary.totalTopUpsGrantedUsd, 0)} top-ups
          </p>
        </article>

        <article className="preline-card flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Actual PAYG spend
            </span>
            <span className="grid size-7 place-items-center rounded-lg bg-blue-1 text-plot">
              <Layers className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
          <p
            title={formatUsdSubtitle(summary.totalActualSpendUsd, 2) ?? undefined}
            className="mt-2.5 text-[24px] leading-tight font-semibold tracking-tight text-ink tabular-nums-strict"
          >
            {fmtMoney(summary.totalActualSpendUsd)}
          </p>
          <p className="mt-2 text-xs text-muted tabular-nums-strict">
            {!hasSpend
              ? 'No spend in this period yet'
              : summary.unallocatedDirectVertexUsd > 0
                ? `Includes ${fmtMoney(summary.unallocatedDirectVertexUsd)} that belongs to no cost center`
                : 'All of it belongs to a cost center'}
          </p>
        </article>

        <article className="preline-card flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Budget variance (BvA)
            </span>
            <span className="grid size-7 place-items-center rounded-lg bg-well text-muted">
              <Scale className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
          {hasSpend ? (
            <p
              title={formatUsdSubtitle(summary.netVarianceUsd, 0) ?? undefined}
              className={cn(
                'mt-2.5 text-[24px] leading-tight font-semibold tracking-tight tabular-nums-strict',
                summary.netVarianceUsd <= 0 ? 'text-positive' : 'text-status-alert',
              )}
            >
              {summary.netVarianceUsd <= 0 ? '-' : '+'}
              {fmtMoney(Math.abs(summary.netVarianceUsd), 0)}
            </p>
          ) : (
            <NoDataValue />
          )}
          <p className="mt-2 text-xs text-muted">
            {!hasSpend
              ? 'Shows after the first spend'
              : summary.netVarianceUsd <= 0
                ? 'Under allocated budget'
                : 'Over base allocation'}
          </p>
        </article>

        <article className="preline-card flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Stranded allocation
            </span>
            <span className="grid size-7 place-items-center rounded-lg bg-well text-muted">
              <TrendingDown className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
          {hasSpend ? (
            <p
              title={formatUsdSubtitle(summary.strandedBudgetUsd, 0) ?? undefined}
              className="mt-2.5 text-[24px] leading-tight font-semibold tracking-tight text-ink tabular-nums-strict"
            >
              {fmtMoney(summary.strandedBudgetUsd, 0)}
            </p>
          ) : (
            <NoDataValue />
          )}
          <p className="mt-2 text-xs text-muted tabular-nums-strict">
            {hasSpend
              ? `${summary.underUtilizedCount} under-utilized (<25%) · ${summary.constrainedCount} constrained (≥90%)`
              : 'Shows after the first spend'}
          </p>
        </article>
      </section>

      {/* Calm Month-End Period Close Lock Bar */}
      <section
        data-testid="period-close-lock-bar"
        className="preline-card flex flex-wrap items-center justify-between gap-3 px-5 py-3.5"
      >
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span
            className={cn(
              'grid size-7 shrink-0 place-items-center rounded-lg',
              isPeriodLocked
                ? 'bg-positive-soft text-positive'
                : 'bg-well text-muted',
            )}
          >
            {isPeriodLocked ? (
              <Lock className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
            ) : (
              <Unlock className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
            )}
          </span>
          <span className="font-semibold text-ink">Period Close · {activeBillingMonth}</span>
          <StatusTag
            label={isPeriodLocked ? 'LOCKED' : 'OPEN'}
            tone={isPeriodLocked ? 'healthy' : 'neutral'}
            mono
          />
          {currentLock ? (
            <span className="rounded-full border border-line bg-paper px-2.5 py-0.5 font-mono-tabular text-[11px] text-mid">
              FX {currentLock.frozenCurrency} @ {currentLock.frozenFxRate}
            </span>
          ) : null}
          {isPeriodLocked && currentLock?.exportSha256 ? (
            <button
              type="button"
              data-testid="period-lock-sha256-badge"
              title={`Copy SHA-256 export checksum: ${currentLock.exportSha256}`}
              onClick={() => {
                if (typeof navigator !== 'undefined' && navigator.clipboard) {
                  void navigator.clipboard.writeText(currentLock.exportSha256 ?? '');
                }
                setCopiedChecksum(true);
                window.setTimeout(() => setCopiedChecksum(false), 1800);
              }}
              className="inline-flex items-center gap-1.5 rounded-full border border-line bg-card px-2.5 py-0.5 font-mono-tabular text-[11px] text-mid transition-colors hover:border-plot hover:text-plot"
            >
              {copiedChecksum ? (
                <Check className="size-3 text-positive" aria-hidden="true" />
              ) : (
                <Copy className="size-3 text-muted" aria-hidden="true" />
              )}
              <span>SHA-256 {currentLock.exportSha256.slice(0, 12)}…</span>
            </button>
          ) : (
            <span className="text-muted">
              Lock month-end close to freeze FX rate and stamp a deterministic SHA-256 checksum.
            </span>
          )}
        </div>

        {isOrgAdmin ? (
          <button
            type="button"
            id="btn-toggle-period-lock"
            data-testid="btn-toggle-period-lock"
            disabled={togglingLock}
            onClick={() => void handleTogglePeriodLock()}
            className={cn(
              'h-8 shrink-0 text-xs',
              isPeriodLocked ? 'ledger-btn-secondary' : 'ledger-btn-primary',
            )}
          >
            {isPeriodLocked ? (
              <Unlock className="size-3.5" aria-hidden="true" />
            ) : (
              <Lock className="size-3.5" aria-hidden="true" />
            )}
            {togglingLock
              ? 'Updating…'
              : isPeriodLocked
                ? `Unlock ${activeBillingMonth}`
                : `Lock ${activeBillingMonth}`}
          </button>
        ) : null}
      </section>

      {/* Band 2: Cost-Center Budget vs. Actual (BvA) Ledger */}
      <section className="preline-card overflow-hidden" data-testid="cost-center-bva-table">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-ink">
                Cost-center showback &amp; chargeback (BvA)
              </h2>
              <span
                data-testid="chargeback-calendar-scope-pill"
                className="rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-[11px] font-medium text-mid"
              >
                {month
                  ? `Billing month ${month}`
                  : range === 'last_month'
                    ? 'Last billing month'
                    : 'This billing month so far'}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-muted">
              Period {report.billingPeriodStart.slice(0, 10)} to {lastBilledDay} ({report.timezone}) ·{' '}
              {wasRollingRange
                ? 'This table always covers a billing month, whatever period is chosen above.'
                : 'Ready for monthly ERP / Finance close.'}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {isOrgAdmin && (rebalanceBuOptions.length >= 2 || rebalanceTeamOptions.length >= 2) ? (
              <button
                type="button"
                id="btn-open-rebalance-modal"
                data-testid="btn-open-rebalance-modal"
                onClick={openRebalanceModal}
                className="ledger-btn-secondary h-8 text-xs"
              >
                <ArrowLeftRight className="size-3.5 text-plot" aria-hidden="true" />
                Rebalance Budget
              </button>
            ) : null}
            <span className="shrink-0 rounded-full border border-line bg-paper px-2.5 py-0.5 font-mono-tabular text-xs font-medium text-mid">
              {pluralize(costCenterRows.length, 'cost center')}
            </span>
          </div>
        </div>

        {costCenterRows.length === 0 ? (
          <PrelineEmptyState
            title="No cost centers configured"
            description="Assign Cost Center codes to Business Units under Budgets → Structure to enable ERP showback and chargeback."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] border-collapse text-left text-[12.5px] xl:min-w-0">
              <thead>
                <tr>
                  <th className="ledger-th">Cost Center &amp; BU</th>
                  <th className="ledger-th text-right">Active / Prov.</th>
                  <th className="ledger-th text-right">Effective Cap</th>
                  <th className="ledger-th text-right">Actual PAYG</th>
                  <th className="ledger-th text-right">Variance (BvA)</th>
                  {showSeatComparison ? (
                    <th
                      title="What seats for the active people would have cost, minus the actual spend. A plus means seats cost more."
                      className="ledger-th text-right"
                    >
                      Compared with seats
                    </th>
                  ) : null}
                  <th className="ledger-th">Allocation Health</th>
                  {canEditPolicy ? <th className="ledger-th text-right">Action</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {costCenterRows.map((row) => (
                  <tr key={row.costCenter} className="transition-colors hover:bg-surface-hover">
                    <td className="px-3.5 py-3">
                      <div className="font-mono-tabular font-semibold text-ink">
                        {row.costCenter}
                      </div>
                      <div
                        className="max-w-[200px] truncate text-[11.5px] text-muted"
                        title={row.buNames.join(', ')}
                      >
                        {row.buNames.join(', ')}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-mid">
                      {row.activeUsers} / {row.provisionedUsers}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular text-ink">
                      {row.utilizationPct === null && row.effectiveBudgetUsd === 0 ? (
                        <span className="rounded-full border border-line bg-well px-2 py-0.5 text-[11px] font-medium text-mid">
                          Uncapped
                        </span>
                      ) : (
                        <>
                          <div title={formatUsdSubtitle(row.effectiveBudgetUsd, 0) ?? undefined}>
                            {fmtMoney(row.effectiveBudgetUsd, 0)}
                          </div>
                          {row.topUpsGrantedUsd > 0 ? (
                            <div className="text-[11px] text-muted">
                              +{fmtMoney(row.topUpsGrantedUsd, 0)} top-up
                            </div>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="px-3.5 py-3 text-right font-mono-tabular font-semibold text-ink">
                      <div title={formatUsdSubtitle(row.actualSpendUsd, 2) ?? undefined}>
                        {fmtMoney(row.actualSpendUsd)}
                      </div>
                      {row.utilizationPct !== null ? (
                        <div className="mt-1 ml-auto flex max-w-[96px] flex-col items-end gap-1">
                          <span className="text-[10.5px] font-normal text-muted">
                            {formatPercent(row.utilizationPct)} used
                          </span>
                          <SegmentedMicroMeter
                            valuePct={row.utilizationPct}
                            segments={8}
                            tone={
                              row.utilizationPct >= 100
                                ? 'blocked'
                                : row.utilizationPct >= 85
                                  ? 'alert'
                                  : 'primary'
                            }
                            className="w-full"
                          />
                        </div>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                      {!hasSpend || (row.utilizationPct === null && row.effectiveBudgetUsd === 0) ? (
                        <span className="text-muted">—</span>
                      ) : (
                        <span
                          title={formatUsdSubtitle(row.varianceUsd, 0) ?? undefined}
                          className={cn(
                            'font-medium',
                            row.varianceUsd <= 0 ? 'text-positive' : 'text-status-alert',
                          )}
                        >
                          {row.varianceUsd <= 0 ? '-' : '+'}
                          {fmtMoney(Math.abs(row.varianceUsd), 0)}
                        </span>
                      )}
                    </td>
                    {showSeatComparison ? (
                      <td className="whitespace-nowrap px-3.5 py-3 text-right font-mono-tabular">
                        {typeof row.paygVsSeatsSavingsUsd === 'number' ? (
                          <span
                            title={formatUsdSubtitle(row.paygVsSeatsSavingsUsd, 0) ?? undefined}
                            className={cn(
                              'font-semibold',
                              row.paygVsSeatsSavingsUsd >= 0
                                ? 'text-positive'
                                : 'text-status-alert',
                            )}
                          >
                            {row.paygVsSeatsSavingsUsd >= 0 ? '+' : '-'}
                            {fmtMoney(Math.abs(row.paygVsSeatsSavingsUsd), 0)}
                          </span>
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                    ) : null}
                    <td className="whitespace-nowrap px-3.5 py-3">
                      {(() => {
                        const health = describeAllocationHealth(row, hasSpend);
                        return (
                          <span
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium',
                              health.chipClass,
                            )}
                          >
                            <span
                              aria-hidden="true"
                              className={cn('size-1.5 rounded-full', health.dotClass)}
                            />
                            {health.label}
                          </span>
                        );
                      })()}
                    </td>
                    {canEditPolicy ? (
                      <td className="whitespace-nowrap px-3.5 py-3 text-right">
                        {row.buIds[0] ? (
                          <button
                            type="button"
                            onClick={() => onOpenScopePolicy('bu', row.buIds[0])}
                            className="inline-flex items-center gap-1 rounded-lg border border-line bg-card px-2.5 py-1 text-[11.5px] font-medium text-mid transition-colors hover:border-line-strong hover:bg-well hover:text-ink"
                          >
                            <SlidersHorizontal className="size-3" aria-hidden="true" />
                            Cap
                          </button>
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Band 3: FOCUS 1.2 Standard Export + Executive FinOps Digest */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* FOCUS 1.2 Export & Preview (Strictly non-clipping 6 columns at 1440px) */}
        <article className="preline-card flex flex-col overflow-hidden lg:col-span-7" data-testid="focus-12-card">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
            <div className="min-w-0 flex-1">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
                <FileSpreadsheet className="size-4 shrink-0 text-plot" strokeWidth={1.75} aria-hidden="true" />
                <span className="truncate">FinOps Foundation FOCUS 1.2 export</span>
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Normalized daily × cost center × model × token SKU (ListCost vs EffectiveCost) for
                BigQuery, Looker, Power BI, and ERP pipelines.
              </p>
            </div>
            <button
              type="button"
              id="btn-download-focus-csv"
              data-testid="btn-download-focus-csv"
              disabled={exportingFocus}
              onClick={() => void handleDownloadFocusCsv()}
              className="ledger-btn-primary h-9 shrink-0 text-xs"
            >
              <DownloadIcon size={14} />
              {exportingFocus ? 'Exporting…' : `Download FOCUS 1.2 (${summary.totalFocusRows})`}
            </button>
          </div>

          {focusPreview.length === 0 ? (
            <PrelineEmptyState
              title="No FOCUS rows in period"
              description="Usage events in the selected range will appear here normalized to FinOps Foundation FOCUS 1.2."
            />
          ) : (
            <div className="flex-1 overflow-x-auto">
              <table className="w-full min-w-[540px] border-collapse text-left text-[11.5px] lg:min-w-0 lg:table-fixed">
                <thead>
                  <tr>
                    <th className="ledger-th w-[15%] px-2.5 py-2.5" title="Charge Date">
                      Date
                    </th>
                    <th className="ledger-th w-[17%] px-2.5 py-2.5" title="SubAccount (Business Unit)">
                      BU
                    </th>
                    <th className="ledger-th w-[26%] px-2.5 py-2.5" title="SkuPriceId">
                      SKU
                    </th>
                    <th className="ledger-th w-[13%] px-2.5 py-2.5 text-right" title="Pricing Quantity (1M tokens)">
                      Qty
                    </th>
                    <th className="ledger-th w-[14%] px-2.5 py-2.5 text-right" title="ListCost (USD)">
                      List
                    </th>
                    <th className="ledger-th w-[15%] px-2.5 py-2.5 text-right" title="EffectiveCost (USD)">
                      Effective
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line font-mono-tabular">
                  {focusPreview.slice(0, 8).map((r, idx) => (
                    <tr
                      key={`${r.ChargePeriodStart}-${r.SkuPriceId}-${idx}`}
                      className="transition-colors hover:bg-surface-hover"
                    >
                      <td className="truncate whitespace-nowrap px-2.5 py-2.5 tabular-nums text-mid">
                        {r.ChargePeriodStart.slice(0, 10)}
                      </td>
                      <td className="px-2.5 py-2.5 font-sans text-ink">
                        <div className="truncate" title={r.SubAccountName}>
                          {r.SubAccountName}
                        </div>
                      </td>
                      <td className="px-2.5 py-2.5 text-mid">
                        <div className="truncate" title={r.SkuPriceId}>
                          {r.SkuPriceId}
                        </div>
                      </td>
                      <td className="truncate whitespace-nowrap px-2.5 py-2.5 text-right tabular-nums text-mid">
                        {r.PricingQuantity.toFixed(4)}
                      </td>
                      <td
                        title={formatUsdSubtitle(r.ListCost, 4) ?? undefined}
                        className="truncate whitespace-nowrap px-2.5 py-2.5 text-right tabular-nums text-muted"
                      >
                        {fmtMoney(r.ListCost, isUsd ? 4 : undefined)}
                      </td>
                      <td
                        title={formatUsdSubtitle(r.EffectiveCost, 4) ?? undefined}
                        className="truncate whitespace-nowrap px-2.5 py-2.5 text-right font-semibold tabular-nums text-ink"
                      >
                        {fmtMoney(r.EffectiveCost, isUsd ? 4 : undefined)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </article>

        {/* Executive FinOps Digest Preview & Send */}
        <article
          className="preline-card flex flex-col justify-between p-5 lg:col-span-5"
          data-testid="finops-digest-card"
        >
          <div>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-ink">Executive FinOps digest</h2>
              <span className="rounded-full border border-line bg-well px-2.5 py-0.5 text-[11px] font-medium text-mid">
                Slack / Teams
              </span>
            </div>
            <p className="mt-1 text-xs text-muted">
              Concise weekly briefing for Finance and Engineering leadership.
            </p>

            {digest ? (
              <div className="mt-4 space-y-2.5 rounded-xl border border-line bg-paper p-4 text-xs">
                <p className="font-semibold text-ink">
                  {digest.scopeName} · {digest.periodLabel}
                </p>
                <ul className="space-y-1.5 text-mid tabular-nums-strict">
                  <li className="flex items-start gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-plot" aria-hidden="true" />
                    <span>
                      MTD Spend:{' '}
                      <strong className="text-ink">{fmtMoney(digest.mtdSpendUsd)}</strong>
                      {digest.effectiveBudgetUsd
                        ? ` / ${fmtMoney(digest.effectiveBudgetUsd, 0)} (${digest.utilizationPct?.toFixed(0)}%)`
                        : ''}
                      {digest.projectedEomUsd > 0 ? (
                        <>
                          {' '}
                          · Month-end forecast{' '}
                          <strong className="text-ink">{fmtMoney(digest.projectedEomUsd, 0)}</strong>
                        </>
                      ) : null}
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-teal" aria-hidden="true" />
                    <span>
                      Savings: Cache{' '}
                      <strong
                        className={digest.cacheSavingsUsd > 0 ? 'text-positive' : 'text-ink'}
                      >
                        {fmtMoney(digest.cacheSavingsUsd)}
                      </strong>{' '}
                      + Downgrade{' '}
                      <strong
                        className={digest.downgradeSavingsUsd > 0 ? 'text-positive' : 'text-ink'}
                      >
                        {fmtMoney(digest.downgradeSavingsUsd)}
                      </strong>
                    </span>
                  </li>
                  <li className="flex items-start gap-2">
                    <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-blue-3" aria-hidden="true" />
                    <span>
                      Adoption:{' '}
                      <strong className="text-ink">
                        {digest.activeUsersCount}/{digest.provisionedUsersCount}
                      </strong>{' '}
                      active · Top-ups:{' '}
                      <strong className="text-ink">{digest.pendingTopupsCount}</strong> · Bursts:{' '}
                      <strong className="text-ink">{digest.runawayBurstsCount}</strong>
                    </span>
                  </li>
                  {digest.topMovers.length > 0 ? (
                    <li className="flex items-start gap-2">
                      <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-previous" aria-hidden="true" />
                      <span>
                        Top drivers:{' '}
                        {digest.topMovers
                          .map((m) => `${m.label} (${fmtMoney(m.spendUsd)})`)
                          .join(', ')}
                      </span>
                    </li>
                  ) : null}
                  {digest.topRecommendation ? (
                    <li className="flex items-start gap-2 text-ink">
                      <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-plot" aria-hidden="true" />
                      <span>
                        Next action: <strong>{digest.topRecommendation.title}</strong>
                      </span>
                    </li>
                  ) : null}
                </ul>
              </div>
            ) : (
              <div className="mt-4 rounded-xl border border-line bg-paper p-5 text-xs text-muted">
                The preview could not be loaded. Refresh the page to try again.
              </div>
            )}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-4">
            {!webhookReady ? (
              <>
                <span className="text-xs text-muted">No webhook configured yet.</span>
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="text-xs font-medium text-plot hover:underline"
                >
                  Configure Slack / Teams →
                </button>
              </>
            ) : canSendDigest ? (
              <>
                <select
                  aria-label="Digest channel"
                  value={digestTarget}
                  onChange={(e) => setDigestTarget(e.target.value as 'all' | 'slack' | 'teams')}
                  className="h-9 rounded-lg border border-line bg-card px-2.5 text-xs text-ink focus:border-plot focus:outline-none"
                >
                  <option value="all">All configured</option>
                  {digest?.slackConfigured ? <option value="slack">Slack only</option> : null}
                  {digest?.teamsConfigured ? <option value="teams">Teams only</option> : null}
                </select>
                <button
                  type="button"
                  id="btn-send-finops-digest"
                  disabled={sendingDigest}
                  onClick={() => void handleSendDigest()}
                  className="ledger-btn-primary h-9 text-xs"
                >
                  <Send className="size-3.5" aria-hidden="true" />
                  {sendingDigest ? 'Sending…' : 'Send digest now'}
                </button>
              </>
            ) : (
              <span className="text-xs text-muted">
                Org/BU Admins can deliver digests to Slack &amp; Teams.
              </span>
            )}
          </div>
        </article>
      </section>

      {/* Band 4: Commitments (CUD / GSU) & Effective-Dated Rate Cards */}
      <section
        data-testid="commitments-rate-cards-section"
        className="grid grid-cols-1 gap-4 lg:grid-cols-12"
      >
        {/* Left (7 cols): GCP CUD / GSU Commitment Pools */}
        <article className="preline-card flex flex-col overflow-hidden lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
            <div className="min-w-0">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
                <ShieldCheck className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
                <span>Commitments (GCP CUD &amp; GSU)</span>
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Track monthly committed spend pools against live MTD inference utilization.
              </p>
            </div>
            {isOrgAdmin ? (
              <button
                type="button"
                id="btn-add-commitment"
                data-testid="btn-add-commitment"
                onClick={() => setAddCommitOpen((v) => !v)}
                className="ledger-btn-secondary h-8 text-xs"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                Add Commitment
              </button>
            ) : null}
          </div>

          {addCommitOpen && isOrgAdmin ? (
            <form
              onSubmit={handleCreateCommitment}
              data-testid="add-commitment-form"
              className="space-y-3 border-b border-line bg-paper/60 px-5 py-4 text-xs"
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="commit-name" className="ledger-label">
                    Commitment Name
                  </label>
                  <input
                    id="commit-name"
                    data-testid="commit-name"
                    type="text"
                    required
                    placeholder="e.g. Vertex Gemini 1Y CUD"
                    value={commitName}
                    onChange={(e) => setCommitName(e.target.value)}
                    className="ledger-input text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="commit-type" className="ledger-label">
                    Type
                  </label>
                  <select
                    id="commit-type"
                    value={commitType}
                    onChange={(e) => setCommitType(e.target.value as CommitmentType)}
                    className="ledger-input text-xs"
                  >
                    <option value="gcp_cud">GCP CUD</option>
                    <option value="provisioned_throughput_gsu">Provisioned Throughput (GSU)</option>
                    <option value="enterprise_commit">Enterprise Commit</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div>
                  <label htmlFor="commit-provider" className="ledger-label">
                    Provider
                  </label>
                  <select
                    id="commit-provider"
                    value={commitProvider}
                    onChange={(e) => setCommitProvider(e.target.value)}
                    className="ledger-input text-xs"
                  >
                    <option value="google">Google (Vertex)</option>
                    <option value="anthropic">Anthropic</option>
                    <option value="openai">OpenAI</option>
                    <option value="all">All Providers</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="commit-family" className="ledger-label">
                    Model Family
                  </label>
                  <input
                    id="commit-family"
                    type="text"
                    placeholder="gemini"
                    value={commitFamily}
                    onChange={(e) => setCommitFamily(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="commit-monthly-usd" className="ledger-label">
                    Monthly USD
                  </label>
                  <input
                    id="commit-monthly-usd"
                    data-testid="commit-monthly-usd"
                    type="number"
                    min="1"
                    step="1"
                    required
                    value={commitMonthlyUsd}
                    onChange={(e) => setCommitMonthlyUsd(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="commit-discount-pct" className="ledger-label">
                    Discount (%)
                  </label>
                  <input
                    id="commit-discount-pct"
                    type="number"
                    min="0"
                    max="100"
                    step="1"
                    value={commitDiscountPct}
                    onChange={(e) => setCommitDiscountPct(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex items-center gap-2">
                  <label htmlFor="commit-effective-from" className="text-[11px] font-medium text-muted">
                    Effective from
                  </label>
                  <input
                    id="commit-effective-from"
                    type="date"
                    required
                    value={commitEffectiveFrom}
                    onChange={(e) => setCommitEffectiveFrom(e.target.value)}
                    className="h-8 rounded-lg border border-line bg-card px-2 font-mono-tabular text-xs text-ink"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAddCommitOpen(false)}
                    className="ledger-btn-secondary h-8 text-xs"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    data-testid="btn-save-commitment"
                    disabled={savingCommit}
                    className="ledger-btn-primary h-8 text-xs"
                  >
                    {savingCommit ? 'Saving…' : 'Save Commitment'}
                  </button>
                </div>
              </div>
            </form>
          ) : null}

          <div className="flex-1 p-5">
            {commitmentsData && commitmentsData.commitments.length > 0 ? (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-3 rounded-xl border border-line bg-paper p-3 text-xs">
                  <div>
                    <span className="text-[11px] text-muted">Committed / mo</span>
                    <p className="mt-0.5 font-mono-tabular font-semibold text-ink">
                      {fmtMoney(commitmentsData.summary.totalMonthlyCommitmentUsd, 0)}
                    </p>
                  </div>
                  <div>
                    <span className="text-[11px] text-muted">Overall utilization</span>
                    <p className="mt-0.5 font-mono-tabular font-semibold text-plot">
                      {formatPercent(commitmentsData.summary.overallUtilizationPct, 1)}
                    </p>
                  </div>
                  <div>
                    <span className="text-[11px] text-muted">Est. CUD savings</span>
                    <p className="mt-0.5 font-mono-tabular font-semibold text-positive">
                      +{fmtMoney(commitmentsData.summary.totalEstimatedDiscountSavingsUsd, 0)}
                    </p>
                  </div>
                </div>

                <div className="space-y-3">
                  {commitmentsData.commitments.map((pool) => (
                    <div
                      key={pool.commitmentId}
                      data-testid={`commitment-row-${pool.commitmentId}`}
                      className="rounded-xl border border-line bg-card p-3.5 text-xs"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-ink">{pool.name}</span>
                            <span className="rounded bg-blue-1 px-1.5 py-0.5 text-[10.5px] font-medium text-blue-5">
                              {COMMITMENT_TYPE_LABELS[pool.commitmentType]}
                            </span>
                            {pool.discountPct > 0 ? (
                              <span className="font-mono-tabular text-[11px] font-medium text-positive">
                                -{pool.discountPct}%
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-0.5 font-mono-tabular text-[11px] text-muted">
                            {pool.provider}
                            {pool.modelFamily ? ` · ${pool.modelFamily}` : ''} · since{' '}
                            {pool.effectiveFrom.slice(0, 10)}
                          </p>
                        </div>

                        <div className="flex items-center gap-2">
                          <span className="font-mono-tabular text-xs font-semibold text-ink">
                            {fmtMoney(pool.realizedSpendUsd, 0)} /{' '}
                            {fmtMoney(pool.monthlyCommitmentUsd, 0)}
                          </span>
                          {isOrgAdmin ? (
                            <button
                              type="button"
                              aria-label={`Delete commitment ${pool.name}`}
                              disabled={deletingCommitId === pool.commitmentId}
                              onClick={() => void handleDeleteCommitment(pool.commitmentId)}
                              className="rounded-md p-1 text-muted transition-colors hover:bg-status-blocked-bg hover:text-status-blocked disabled:opacity-50"
                            >
                              <Trash2 className="size-3.5" aria-hidden="true" />
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {/* Live Utilization Bar */}
                      <div className="mt-2.5">
                        <div className="h-2 w-full overflow-hidden rounded-full bg-well">
                          <div
                            className="h-full rounded-full bg-plot transition-all"
                            style={{ width: `${Math.min(100, Math.max(0, pool.utilizationPct))}%` }}
                          />
                        </div>
                        <div className="mt-1 flex items-center justify-between font-mono-tabular text-[11px] text-muted">
                          <span>{formatPercent(pool.utilizationPct, 1)} utilized</span>
                          <span>
                            {pool.overageUsd > 0
                              ? `${fmtMoney(pool.overageUsd, 0)} PAYG overage`
                              : `${fmtMoney(pool.idleWasteUsd, 0)} unused commit`}
                          </span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : loadingAdvanced ? (
              <p className="py-6 text-center text-xs text-muted">Loading commitments…</p>
            ) : (
              <PrelineEmptyState
                title="No commitment pools configured"
                description="Track GCP Committed Use Discounts (CUDs), Vertex Provisioned Throughput (GSU), or enterprise spend commitments."
                actionLabel={isOrgAdmin ? 'Add Commitment' : undefined}
                onAction={isOrgAdmin ? () => setAddCommitOpen(true) : undefined}
              />
            )}
          </div>
        </article>

        {/* Right (5 cols): Effective-Dated Enterprise Rate Cards */}
        <article className="preline-card flex flex-col overflow-hidden lg:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
            <div className="min-w-0">
              <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Percent className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
                <span>Enterprise rate cards</span>
              </h2>
              <p className="mt-0.5 text-xs text-muted">
                Effective-dated contracted discounts per model for FOCUS 1.2 effective cost.
              </p>
            </div>
            {isOrgAdmin ? (
              <button
                type="button"
                id="btn-add-rate-card"
                data-testid="btn-add-rate-card"
                onClick={() => {
                  if (!addRateOpen && !rcModelId && models[0]) {
                    handleSelectRateCardModel(models[0].modelId);
                  }
                  setAddRateOpen((v) => !v);
                }}
                className="ledger-btn-secondary h-8 text-xs"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                Add Discount
              </button>
            ) : null}
          </div>

          {addRateOpen && isOrgAdmin ? (
            <form
              onSubmit={handleCreateRateCard}
              data-testid="add-rate-card-form"
              className="space-y-3 border-b border-line bg-paper/60 px-5 py-4 text-xs"
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="rc-model" className="ledger-label">
                    Model
                  </label>
                  <select
                    id="rc-model"
                    data-testid="rc-model"
                    value={rcModelId || models[0]?.modelId || ''}
                    onChange={(e) => handleSelectRateCardModel(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  >
                    {models.length > 0 ? (
                      models.map((m) => (
                        <option key={m.modelId} value={m.modelId}>
                          {m.displayName}
                        </option>
                      ))
                    ) : (
                      <option value="gemini-4-hydrogen">gemini-4-hydrogen</option>
                    )}
                  </select>
                </div>
                <div>
                  <label htmlFor="rc-effective-from" className="ledger-label">
                    Effective From
                  </label>
                  <input
                    id="rc-effective-from"
                    type="date"
                    required
                    value={rcEffectiveFrom}
                    onChange={(e) => setRcEffectiveFrom(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div>
                  <label htmlFor="rc-discount" className="ledger-label">
                    Discount (%)
                  </label>
                  <input
                    id="rc-discount"
                    data-testid="rc-discount"
                    type="number"
                    min="0"
                    max="100"
                    step="1"
                    value={rcDiscountPct}
                    onChange={(e) => setRcDiscountPct(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="rc-input-usd" className="ledger-label">
                    In $/1M
                  </label>
                  <input
                    id="rc-input-usd"
                    type="number"
                    min="0"
                    step="any"
                    required
                    value={rcInputUsd}
                    onChange={(e) => setRcInputUsd(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="rc-output-usd" className="ledger-label">
                    Out $/1M
                  </label>
                  <input
                    id="rc-output-usd"
                    type="number"
                    min="0"
                    step="any"
                    required
                    value={rcOutputUsd}
                    onChange={(e) => setRcOutputUsd(e.target.value)}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="rc-category" className="ledger-label">
                    Pricing Category
                  </label>
                  <select
                    id="rc-category"
                    value={rcCategory}
                    onChange={(e) => setRcCategory(e.target.value)}
                    className="ledger-input text-xs"
                  >
                    <option value="Committed">Committed</option>
                    <option value="Standard">Standard</option>
                    <option value="Dynamic">Dynamic</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="rc-note" className="ledger-label">
                    Contract Note
                  </label>
                  <input
                    id="rc-note"
                    type="text"
                    placeholder="e.g. FY26 Enterprise Agreement"
                    value={rcNote}
                    onChange={(e) => setRcNote(e.target.value)}
                    className="ledger-input text-xs"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setAddRateOpen(false)}
                  className="ledger-btn-secondary h-8 text-xs"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  data-testid="btn-save-rate-card"
                  disabled={savingRateCard}
                  className="ledger-btn-primary h-8 text-xs"
                >
                  {savingRateCard ? 'Saving…' : 'Save Rate Card'}
                </button>
              </div>
            </form>
          ) : null}

          <div className="flex-1 p-5">
            {rateCards.length > 0 ? (
              <ul className="divide-y divide-line">
                {rateCards.slice(0, 8).map((rc) => (
                  <li
                    key={rc.pricingId}
                    data-testid={`rate-card-row-${rc.pricingId}`}
                    className="py-2.5 text-xs first:pt-0 last:pb-0"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold text-ink">
                        {rc.displayName || rc.modelId}
                      </span>
                      <span className="shrink-0 rounded-full bg-positive-soft px-2 py-0.5 font-mono-tabular text-[10.5px] font-semibold text-positive">
                        -{rc.contractedDiscountPct}% · {rc.pricingCategory}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 font-mono-tabular text-[11px] text-muted">
                      <span>
                        In {formatModelRate(rc.inputUsdPer1m)} · Out{' '}
                        {formatModelRate(rc.outputUsdPer1m)}
                      </span>
                      <span>Eff. {rc.effectiveFrom.slice(0, 10)}</span>
                    </div>
                    {rc.note ? (
                      <p className="mt-0.5 truncate text-[11px] text-mid">{rc.note}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : loadingAdvanced ? (
              <p className="py-6 text-center text-xs text-muted">Loading rate cards…</p>
            ) : (
              <PrelineEmptyState
                title="Using standard list pricing"
                description="Add an effective-dated contracted rate card to apply enterprise discounts to EffectiveCost."
                actionLabel={isOrgAdmin ? 'Add Rate Card' : undefined}
                onAction={isOrgAdmin ? () => setAddRateOpen(true) : undefined}
              />
            )}
          </div>
        </article>
      </section>

      {/* Atomic Budget Rebalance Modal */}
      {rebalanceOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="rebalance-modal-title"
          data-testid="rebalance-budget-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px] dark:bg-black/70"
          onClick={() => !rebalanceApplying && !rebalancePreviewing && setRebalanceOpen(false)}
        >
          <div
            className="w-full max-w-lg overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-floating)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-line px-5 py-4">
              <div className="flex items-center gap-2">
                <ArrowLeftRight className="size-4 text-plot" strokeWidth={1.8} aria-hidden="true" />
                <div>
                  <h2 id="rebalance-modal-title" className="text-[15px] font-semibold text-ink">
                    Rebalance Budget Cap
                  </h2>
                  <p className="text-xs text-muted">
                    Atomically shift unspent monthly cap between scopes with zero net org increase.
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close rebalance modal"
                disabled={rebalanceApplying || rebalancePreviewing}
                onClick={() => setRebalanceOpen(false)}
                className="rounded-md p-1 text-muted hover:bg-well hover:text-ink disabled:opacity-50"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-4 p-5 text-xs">
              {rebalanceError ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-status-blocked-border bg-status-blocked-bg/70 px-3 py-2.5 text-status-blocked"
                >
                  <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span>{rebalanceError}</span>
                </div>
              ) : null}

              <div className="flex items-center gap-2">
                <span className="font-medium text-mid">Scope level:</span>
                <div className="inline-flex rounded-lg border border-line bg-well p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      setRebalanceLevel('bu');
                      setFromScopeId(rebalanceBuOptions[0]?.buId ?? '');
                      setToScopeId(rebalanceBuOptions[1]?.buId ?? '');
                      setRebalancePreview(null);
                    }}
                    className={cn(
                      'rounded-md px-2.5 py-0.5 font-medium',
                      rebalanceLevel === 'bu' ? 'bg-card text-ink shadow-2xs' : 'text-mid',
                    )}
                  >
                    Business Units
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setRebalanceLevel('team');
                      setFromScopeId(rebalanceTeamOptions[0]?.id ?? '');
                      setToScopeId(rebalanceTeamOptions[1]?.id ?? '');
                      setRebalancePreview(null);
                    }}
                    className={cn(
                      'rounded-md px-2.5 py-0.5 font-medium',
                      rebalanceLevel === 'team' ? 'bg-card text-ink shadow-2xs' : 'text-mid',
                    )}
                  >
                    Teams
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="rebalance-from" className="ledger-label">
                    From (Stranded Headroom)
                  </label>
                  <select
                    id="rebalance-from"
                    data-testid="rebalance-from"
                    value={fromScopeId}
                    onChange={(e) => {
                      setFromScopeId(e.target.value);
                      setRebalancePreview(null);
                    }}
                    className="ledger-input text-xs"
                  >
                    <option value="">Select source…</option>
                    {activeRebalanceOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label} (Cap {formatCurrency(opt.limitUsd, 0)})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="rebalance-to" className="ledger-label">
                    To (Constrained Scope)
                  </label>
                  <select
                    id="rebalance-to"
                    data-testid="rebalance-to"
                    value={toScopeId}
                    onChange={(e) => {
                      setToScopeId(e.target.value);
                      setRebalancePreview(null);
                    }}
                    className="ledger-input text-xs"
                  >
                    <option value="">Select destination…</option>
                    {activeRebalanceOptions.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label} (Cap {formatCurrency(opt.limitUsd, 0)})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label htmlFor="rebalance-amount" className="ledger-label">
                    Amount (USD)
                  </label>
                  <input
                    id="rebalance-amount"
                    data-testid="rebalance-amount"
                    type="number"
                    min="1"
                    step="1"
                    value={rebalanceAmount}
                    onChange={(e) => {
                      setRebalanceAmount(e.target.value);
                      setRebalancePreview(null);
                    }}
                    className="ledger-input font-mono-tabular text-xs"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="rebalance-reason" className="ledger-label">
                    Audit Reason
                  </label>
                  <input
                    id="rebalance-reason"
                    data-testid="rebalance-reason"
                    type="text"
                    value={rebalanceReason}
                    onChange={(e) => {
                      setRebalanceReason(e.target.value);
                      setRebalancePreview(null);
                    }}
                    className="ledger-input text-xs"
                  />
                </div>
              </div>

              {rebalancePreview ? (
                <div
                  data-testid="rebalance-dryrun-preview"
                  className="space-y-2 rounded-xl border border-accent-border bg-accent-subtle/40 p-3.5"
                >
                  <div className="flex items-center gap-1.5 font-semibold text-ink">
                    <CheckCircle2 className="size-3.5 text-plot" aria-hidden="true" />
                    Dry-Run Rebalance Preview ({fmtMoney(rebalancePreview.amountUsd, 0)})
                  </div>
                  <div className="space-y-1.5 font-mono-tabular text-[11.5px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-sans text-mid">
                        From: <strong className="text-ink">{rebalancePreview.from.scopeName}</strong>
                      </span>
                      <span className="shrink-0">
                        {fmtMoney(rebalancePreview.from.previousMonthlyUsdLimit, 0)} →{' '}
                        <strong className="text-ink">
                          {fmtMoney(rebalancePreview.from.newMonthlyUsdLimit, 0)}
                        </strong>
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-sans text-mid">
                        To: <strong className="text-ink">{rebalancePreview.to.scopeName}</strong>
                      </span>
                      <span className="shrink-0">
                        {fmtMoney(rebalancePreview.to.previousMonthlyUsdLimit, 0)} →{' '}
                        <strong className="text-positive">
                          {fmtMoney(rebalancePreview.to.newMonthlyUsdLimit, 0)}
                        </strong>
                      </span>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line bg-paper/60 px-5 py-3.5">
              <button
                type="button"
                disabled={rebalancePreviewing || rebalanceApplying}
                onClick={() => setRebalanceOpen(false)}
                className="ledger-btn-secondary text-xs"
              >
                Cancel
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  id="btn-rebalance-preview"
                  data-testid="btn-rebalance-preview"
                  disabled={rebalancePreviewing || rebalanceApplying}
                  onClick={() => void handleRebalanceDryRun()}
                  className="ledger-btn-secondary text-xs"
                >
                  {rebalancePreviewing ? 'Checking…' : 'Dry-Run Preview'}
                </button>
                <button
                  type="button"
                  id="btn-rebalance-confirm"
                  data-testid="btn-rebalance-confirm"
                  disabled={!rebalancePreview || rebalanceApplying || rebalancePreviewing}
                  onClick={() => void handleRebalanceApply()}
                  className="ledger-btn-primary text-xs"
                >
                  {rebalanceApplying ? 'Applying…' : 'Confirm Rebalance'}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

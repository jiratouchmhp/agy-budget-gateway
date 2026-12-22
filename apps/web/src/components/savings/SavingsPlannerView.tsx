import { useMemo, useState } from 'react';
import {
  simulateWhatIfScenario,
  type DisplayCurrency,
  type ScopeType,
  type WhatIfBaseline,
} from '@agy/shared';
import { bulkApplyBudget, type BulkApplyCapResponse } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatPercent, formatUsdSubtitle, pluralize } from '../../utils/format';
import { WhatIfImpactChart } from '../charts/FinOpsCharts';
import { formatSummaryMoney } from '../finops/finopsFormat';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { EmptyNote, Section, Stat } from '../ui/Page';

export function SavingsPlannerView({
  baseline,
  scopeName,
  scopeType,
  scopeId,
  displayCurrency,
  exchangeRateToUsd,
  onPolicyApplied,
}: {
  baseline: WhatIfBaseline;
  scopeName: string;
  scopeType: ScopeType;
  scopeId: string;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
  onPolicyApplied: () => void;
}) {
  const { tree, role, buId, teamId, can, reloadTree } = useSession();
  const { pushToast } = useToast();

  const fmtMoney = (usd: number) => formatSummaryMoney(usd, displayCurrency, exchangeRateToUsd);

  const defaultTarget =
    baseline.targetEconomyModels.find((m) => m.modelId === 'gemini-4-hydrogen')?.modelId ??
    baseline.targetEconomyModels[0]?.modelId ??
    'gemini-4-hydrogen';

  const [frontierShiftPct, setFrontierShiftPct] = useState(30);
  const [targetEconomyModelId, setTargetEconomyModelId] = useState(defaultTarget);
  const [targetCacheHitPct, setTargetCacheHitPct] = useState(
    Math.min(85, Math.max(Math.round(baseline.currentCacheHitRatePct), 70)),
  );
  const [thinkingReductionPct, setThinkingReductionPct] = useState(20);
  const [enableUserCap, setEnableUserCap] = useState(false);
  const [simulatedUserMonthlyCapUsd, setSimulatedUserMonthlyCapUsd] = useState(150);

  // Apply policy dialog state
  const [applyOpen, setApplyOpen] = useState(false);
  const [applyTargetKind, setApplyTargetKind] = useState<'bu' | 'team' | 'user'>('bu');
  const [applyTargetId, setApplyTargetId] = useState('');
  const [applyMonthlyCapUsd, setApplyMonthlyCapUsd] = useState('150');
  const [applyDowngradePct, setApplyDowngradePct] = useState('90');
  const [applyPreview, setApplyPreview] = useState<BulkApplyCapResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [applySubmitting, setApplySubmitting] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  const canApplyPolicy = can.canEditMemberCaps;

  // Scope options filtered cleanly by role so no user can ever pick a forbidden target.
  const buOptions = useMemo(() => {
    if (role === 'team_manager') return [];
    const org = tree?.organizations?.[0];
    const active = (org?.businessUnits ?? []).filter((b) => b.active);
    if (role === 'bu_admin' && buId) {
      return active.filter((b) => b.buId === buId);
    }
    return active;
  }, [tree, role, buId]);

  const teamOptions = useMemo(() => {
    const org = tree?.organizations?.[0];
    const allTeams = (org?.businessUnits ?? [])
      .filter((b) => b.active)
      .flatMap((bu) =>
        bu.teams
          .filter((t) => t.active)
          .map((t) => ({ teamId: t.teamId, name: t.name, buId: bu.buId, buName: bu.name })),
      );
    if (role === 'team_manager' && teamId) {
      return allTeams.filter((t) => t.teamId === teamId);
    }
    if (role === 'bu_admin' && buId) {
      return allTeams.filter((t) => t.buId === buId);
    }
    return allTeams;
  }, [tree, role, buId, teamId]);

  const result = useMemo(
    () =>
      simulateWhatIfScenario(baseline, {
        frontierShiftPct,
        targetEconomyModelId,
        targetCacheHitPct,
        thinkingReductionPct,
        simulatedUserMonthlyCapUsd: enableUserCap ? simulatedUserMonthlyCapUsd : null,
      }),
    [
      baseline,
      frontierShiftPct,
      targetEconomyModelId,
      targetCacheHitPct,
      thinkingReductionPct,
      enableUserCap,
      simulatedUserMonthlyCapUsd,
    ],
  );

  const targetEconomyModelName =
    baseline.targetEconomyModels.find((m) => m.modelId === targetEconomyModelId)?.displayName ??
    targetEconomyModelId;

  function applyPreset(preset: 'balanced' | 'stronger' | 'cache' | 'reset') {
    if (preset === 'reset') {
      setFrontierShiftPct(0);
      setTargetCacheHitPct(Math.round(baseline.currentCacheHitRatePct));
      setThinkingReductionPct(0);
      setEnableUserCap(false);
      return;
    }
    if (preset === 'balanced') {
      setFrontierShiftPct(35);
      setTargetCacheHitPct(Math.max(70, Math.round(baseline.currentCacheHitRatePct)));
      setThinkingReductionPct(25);
      setEnableUserCap(false);
    } else if (preset === 'stronger') {
      setFrontierShiftPct(60);
      setTargetCacheHitPct(80);
      setThinkingReductionPct(40);
      setEnableUserCap(true);
      setSimulatedUserMonthlyCapUsd(125);
    } else {
      setFrontierShiftPct(0);
      setTargetCacheHitPct(80);
      setThinkingReductionPct(15);
      setEnableUserCap(false);
    }
  }

  function buildBulkPayload(
    dryRun: boolean,
    overrides?: {
      kind?: 'bu' | 'team' | 'user';
      targetId?: string;
      monthlyCap?: string;
      downgradePct?: string;
    },
  ) {
    const kind = overrides?.kind ?? applyTargetKind;
    const id = (overrides?.targetId ?? applyTargetId).trim();
    const monthlyUsdLimit = Number(overrides?.monthlyCap ?? applyMonthlyCapUsd);
    const downgradePct = Math.max(
      50,
      Math.min(100, Math.round(Number(overrides?.downgradePct ?? applyDowngradePct) || 90)),
    );
    if (!Number.isFinite(monthlyUsdLimit) || monthlyUsdLimit < 0) {
      throw new Error('Monthly limit per person must be zero or a positive number.');
    }
    if (!id) {
      throw new Error('Choose a unit or team to apply this policy to.');
    }
    return {
      ...(kind === 'bu'
        ? { buId: id }
        : kind === 'team'
          ? { teamId: id }
          : { userIds: [id] }),
      monthlyUsdLimit,
      dailyCapMode: 'keep' as const,
      downgradePct,
      hardStopPct: 100,
      dryRun,
    };
  }

  async function runPreview(overrides?: {
    kind?: 'bu' | 'team' | 'user';
    targetId?: string;
    monthlyCap?: string;
    downgradePct?: string;
  }) {
    setApplyError(null);
    setPreviewLoading(true);
    try {
      const payload = buildBulkPayload(true, overrides);
      const preview = await bulkApplyBudget(payload);
      setApplyPreview(preview);
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : 'Could not preview who would be affected.');
      setApplyPreview(null);
    } finally {
      setPreviewLoading(false);
    }
  }

  function openApplyDialog() {
    setApplyError(null);
    setApplyPreview(null);
    const suggestedCap = enableUserCap
      ? simulatedUserMonthlyCapUsd
      : Math.max(
          25,
          Math.round(
            (baseline.activeUsersCount > 0
              ? result.simulatedMonthlyUsd / baseline.activeUsersCount
              : simulatedUserMonthlyCapUsd) / 5,
          ) * 5 || 150,
        );
    const nextCapStr = String(suggestedCap);
    const nextDgStr = frontierShiftPct >= 40 ? '80' : '90';
    setApplyMonthlyCapUsd(nextCapStr);
    setApplyDowngradePct(nextDgStr);

    let nextKind: 'bu' | 'team' | 'user' = 'bu';
    let nextId = '';
    if (scopeType === 'user' && scopeId) {
      nextKind = 'user';
      nextId = scopeId;
    } else if (scopeType === 'team' && scopeId && teamOptions.some((t) => t.teamId === scopeId)) {
      nextKind = 'team';
      nextId = scopeId;
    } else if (scopeType === 'bu' && scopeId && buOptions.some((b) => b.buId === scopeId)) {
      nextKind = 'bu';
      nextId = scopeId;
    } else if (buOptions.length > 0) {
      nextKind = 'bu';
      nextId = buOptions[0].buId;
    } else if (teamOptions.length > 0) {
      nextKind = 'team';
      nextId = teamOptions[0].teamId;
    }

    setApplyTargetKind(nextKind);
    setApplyTargetId(nextId);
    setApplyOpen(true);

    if (nextId) {
      void runPreview({
        kind: nextKind,
        targetId: nextId,
        monthlyCap: nextCapStr,
        downgradePct: nextDgStr,
      });
    }
  }

  async function handleConfirmApply() {
    setApplyError(null);
    setApplySubmitting(true);
    try {
      const payload = buildBulkPayload(false);
      const res = await bulkApplyBudget(payload);
      const count = res.updatedCount ?? res.affectedCount ?? res.affectedUserCount ?? 0;
      pushToast({
        variant: 'success',
        title: `Policy applied to ${pluralize(count, 'person', 'people')}`,
        description: `Monthly limit set to ${fmtMoney(payload.monthlyUsdLimit)}, moving to a cheaper model at ${payload.downgradePct}%.`,
      });
      setApplyOpen(false);
      setApplyPreview(null);
      await reloadTree();
      onPolicyApplied();
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : 'Policy could not be applied.');
    } finally {
      setApplySubmitting(false);
    }
  }

  const hasBaseline = baseline.currentMonthlyRunRateUsd > 0 || baseline.models.length > 0;

  if (!hasBaseline) {
    return (
      <EmptyNote
        title="No usage baseline yet"
        body="Once people send requests, you can model lighter model routing, higher cache hit rates, and monthly limits here before applying any changes."
      />
    );
  }

  const affectedPreviewCount =
    applyPreview?.affectedCount ?? applyPreview?.affectedUserCount ?? 0;

  return (
    <div className="space-y-8" data-testid="savings-planner-view">
      {/* Intro & presets */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-4">
        <p className="max-w-[68ch] text-body text-mid">
          Based on the last {baseline.periodDays} days of real usage in{' '}
          <strong className="font-semibold text-ink">{scopeName}</strong>, projected to a 30-day
          month. Nothing changes until you apply a policy.
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => applyPreset('balanced')} className="ledger-btn-secondary">
            Balanced
          </button>
          <button type="button" onClick={() => applyPreset('stronger')} className="ledger-btn-secondary">
            Stronger controls
          </button>
          <button type="button" onClick={() => applyPreset('cache')} className="ledger-btn-secondary">
            Cache focus
          </button>
          <button type="button" onClick={() => applyPreset('reset')} className="ledger-btn-secondary">
            Reset
          </button>
        </div>
      </div>

      {/* Main 2-column planner — hairline separated, zero boxes inside boxes */}
      <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
        {/* Left: 4 levers */}
        <Section
          title="Adjust assumptions"
          hint="Move the sliders to see how changes combine without double-counting."
          className="lg:col-span-5"
        >
          <div className="divide-y divide-line border-t border-line">
            {/* Lever 1 */}
            <div className="space-y-2.5 py-4">
              <div className="flex items-baseline justify-between gap-2 text-body">
                <label htmlFor="plan-frontier-shift" className="font-medium text-ink">
                  Shift heavy model traffic
                </label>
                <span className="font-mono-tabular font-semibold text-plot">
                  {frontierShiftPct}%
                </span>
              </div>
              <input
                id="plan-frontier-shift"
                type="range"
                min={0}
                max={80}
                step={5}
                value={frontierShiftPct}
                onChange={(e) => setFrontierShiftPct(Number(e.target.value))}
                className="w-full accent-[var(--plot)]"
              />
              <div className="flex flex-wrap items-center justify-between gap-2 text-small text-muted">
                <label htmlFor="plan-target-model">Move traffic to</label>
                <select
                  id="plan-target-model"
                  value={targetEconomyModelId}
                  onChange={(e) => setTargetEconomyModelId(e.target.value)}
                  className="h-9 rounded-lg border border-line bg-card px-2.5 text-small text-ink focus:border-plot focus:outline-none"
                >
                  {baseline.targetEconomyModels.map((m) => (
                    <option key={m.modelId} value={m.modelId}>
                      {m.displayName}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Lever 2 */}
            <div className="space-y-2.5 py-4">
              <div className="flex items-baseline justify-between gap-2 text-body">
                <label htmlFor="plan-cache-target" className="font-medium text-ink">
                  Prompt cache hit target
                </label>
                <span className="font-mono-tabular font-semibold text-plot">
                  {targetCacheHitPct}%
                </span>
              </div>
              <input
                id="plan-cache-target"
                type="range"
                min={0}
                max={90}
                step={5}
                value={targetCacheHitPct}
                onChange={(e) => setTargetCacheHitPct(Number(e.target.value))}
                className="w-full accent-[var(--plot)]"
              />
              <p className="text-small text-muted tabular-nums">
                Current cache hit rate is {formatPercent(baseline.currentCacheHitRatePct)}. Savings
                count only above this level.
              </p>
            </div>

            {/* Lever 3 */}
            <div className="space-y-2.5 py-4">
              <div className="flex items-baseline justify-between gap-2 text-body">
                <label htmlFor="plan-thinking-cut" className="font-medium text-ink">
                  Trim extra reasoning tokens
                </label>
                <span className="font-mono-tabular font-semibold text-plot">
                  -{thinkingReductionPct}%
                </span>
              </div>
              <input
                id="plan-thinking-cut"
                type="range"
                min={0}
                max={60}
                step={5}
                value={thinkingReductionPct}
                onChange={(e) => setThinkingReductionPct(Number(e.target.value))}
                className="w-full accent-[var(--plot)]"
              />
              <p className="text-small text-muted tabular-nums">
                Current reasoning spend pace is {fmtMoney(baseline.currentThinkingCostUsd)} a month.
              </p>
            </div>

            {/* Lever 4 */}
            <div className="space-y-2.5 py-4">
              <div className="flex items-center justify-between gap-2 text-body">
                <label className="flex cursor-pointer items-center gap-2 font-medium text-ink">
                  <input
                    type="checkbox"
                    checked={enableUserCap}
                    onChange={(e) => setEnableUserCap(e.target.checked)}
                    className="size-4 rounded accent-[var(--plot)]"
                  />
                  <span>Test a monthly limit per person</span>
                </label>
                <span
                  title={
                    enableUserCap
                      ? (formatUsdSubtitle(simulatedUserMonthlyCapUsd, 0) ?? undefined)
                      : undefined
                  }
                  className="font-mono-tabular font-semibold text-plot"
                >
                  {enableUserCap ? fmtMoney(simulatedUserMonthlyCapUsd) : 'Off'}
                </span>
              </div>
              {enableUserCap ? (
                <>
                  <input
                    id="plan-user-cap"
                    aria-label="Monthly limit per person"
                    type="range"
                    min={25}
                    max={500}
                    step={25}
                    value={simulatedUserMonthlyCapUsd}
                    onChange={(e) => setSimulatedUserMonthlyCapUsd(Number(e.target.value))}
                    className="w-full accent-[var(--plot)]"
                  />
                  <p className="text-small text-muted tabular-nums">
                    Checked against {baseline.activeUsersCount.toLocaleString('en-US')} active{' '}
                    {baseline.activeUsersCount === 1 ? 'person' : 'people'} in this scope.
                  </p>
                </>
              ) : (
                <p className="text-small text-muted">
                  Turn on to see how many people would move to a cheaper model or stop at a tighter
                  monthly limit.
                </p>
              )}
            </div>
          </div>
        </Section>

        {/* Right: Projected savings & impact */}
        <div className="space-y-6 lg:col-span-7">
          <div className="grid grid-cols-1 gap-6 border-y border-line py-5 sm:grid-cols-3">
            <Stat
              label="Monthly savings"
              value={
                <span data-testid="sim-monthly-savings" className="text-positive">
                  {fmtMoney(result.monthlySavingsUsd)}
                </span>
              }
              note={`-${result.savingsPct.toFixed(1)}% from current pace`}
              tone={result.monthlySavingsUsd > 0 ? 'good' : 'plain'}
            />
            <Stat
              label="12-month impact"
              value={fmtMoney(result.annualizedSavingsUsd)}
              note="At this monthly pace"
            />
            <Stat
              label="People affected by cap"
              value={
                enableUserCap
                  ? `${result.capImpact.usersHittingDowngradeCount} of ${result.capImpact.activeUsersCount}`
                  : 'None'
              }
              note={
                enableUserCap
                  ? `${result.capImpact.usersHittingHardStopCount} stopped at the cap · ${result.capImpact.impactedUserPct.toFixed(0)}% affected`
                  : 'Routing and cache changes only'
              }
              tone={
                enableUserCap && result.capImpact.usersHittingHardStopCount > 0 ? 'watch' : 'plain'
              }
            />
          </div>

          <WhatIfImpactChart
            result={result}
            displayCurrency={displayCurrency}
            exchangeRateToUsd={exchangeRateToUsd}
          />

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5">
            <p className="text-small text-muted">
              {canApplyPolicy
                ? 'Review exact impact in a confirmation dialog before updating monthly limits.'
                : 'You can model changes here. Ask an administrator to apply policy updates.'}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Link to={{ page: 'budgets' }} className="ledger-btn-secondary">
                Open Budgets
              </Link>
              {canApplyPolicy ? (
                <button
                  type="button"
                  data-testid="btn-whatif-apply-policy"
                  onClick={openApplyDialog}
                  className="ledger-btn-primary"
                >
                  Apply policy
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>

      {/* Apply policy confirmation dialog */}
      {applyOpen ? (
        <Dialog
          title="Apply monthly cap policy"
          testId="whatif-apply-modal"
          busy={applySubmitting || previewLoading}
          onClose={() => setApplyOpen(false)}
          footer={
            <>
              <button
                type="button"
                disabled={applySubmitting || previewLoading}
                onClick={() => setApplyOpen(false)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="btn-whatif-dryrun-preview"
                disabled={previewLoading || applySubmitting || !applyTargetId}
                onClick={() => void runPreview()}
                className="ledger-btn-secondary"
              >
                {previewLoading ? 'Checking…' : 'Preview impact'}
              </button>
              <button
                type="button"
                data-testid="btn-whatif-confirm-apply"
                disabled={!applyPreview || applySubmitting || previewLoading || !applyTargetId}
                onClick={() => void handleConfirmApply()}
                className="ledger-btn-primary"
              >
                {applySubmitting
                  ? 'Applying…'
                  : `Apply to ${pluralize(affectedPreviewCount, 'person', 'people')}`}
              </button>
            </>
          }
        >
          <div className="space-y-4 text-body">
            <p className="text-small text-mid">
              Choose who this monthly limit applies to. Daily limits stay unchanged, and you can
              review the exact list of affected people before confirming.
            </p>

            {applyError ? (
              <div
                role="alert"
                className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
              >
                {applyError}
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="whatif-target-kind" className="ledger-label">
                  Scope level
                </label>
                <select
                  id="whatif-target-kind"
                  value={applyTargetKind}
                  onChange={(e) => {
                    const nextKind = e.target.value as 'bu' | 'team' | 'user';
                    setApplyTargetKind(nextKind);
                    setApplyPreview(null);
                    if (nextKind === 'bu') setApplyTargetId(buOptions[0]?.buId ?? '');
                    else if (nextKind === 'team') setApplyTargetId(teamOptions[0]?.teamId ?? '');
                    else setApplyTargetId(scopeType === 'user' ? scopeId : '');
                  }}
                  className="ledger-input"
                >
                  {buOptions.length > 0 ? <option value="bu">Business unit</option> : null}
                  {teamOptions.length > 0 ? <option value="team">Team</option> : null}
                  {scopeType === 'user' && scopeId ? (
                    <option value="user">Selected person ({scopeName})</option>
                  ) : null}
                </select>
              </div>

              <div>
                <label htmlFor="whatif-target-id" className="ledger-label">
                  {applyTargetKind === 'bu'
                    ? 'Business unit'
                    : applyTargetKind === 'team'
                      ? 'Team'
                      : 'Person'}
                </label>
                {applyTargetKind === 'bu' ? (
                  <select
                    id="whatif-target-id"
                    data-testid="whatif-target-id"
                    value={applyTargetId}
                    onChange={(e) => {
                      setApplyTargetId(e.target.value);
                      setApplyPreview(null);
                    }}
                    className="ledger-input"
                  >
                    <option value="">Choose a unit…</option>
                    {buOptions.map((b) => (
                      <option key={b.buId} value={b.buId}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                ) : applyTargetKind === 'team' ? (
                  <select
                    id="whatif-target-id"
                    data-testid="whatif-target-id"
                    value={applyTargetId}
                    onChange={(e) => {
                      setApplyTargetId(e.target.value);
                      setApplyPreview(null);
                    }}
                    className="ledger-input"
                  >
                    <option value="">Choose a team…</option>
                    {teamOptions.map((t) => (
                      <option key={t.teamId} value={t.teamId}>
                        {t.buName} / {t.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    id="whatif-target-id"
                    type="text"
                    readOnly
                    value={scopeName}
                    className="ledger-input bg-well text-mid"
                  />
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="whatif-apply-monthly-cap" className="ledger-label">
                  Monthly limit per person (USD)
                </label>
                <input
                  id="whatif-apply-monthly-cap"
                  data-testid="whatif-apply-monthly-cap"
                  type="number"
                  min="0"
                  step="1"
                  value={applyMonthlyCapUsd}
                  onChange={(e) => {
                    setApplyMonthlyCapUsd(e.target.value);
                    setApplyPreview(null);
                  }}
                  className="ledger-input font-mono-tabular"
                />
              </div>
              <div>
                <label htmlFor="whatif-apply-downgrade-pct" className="ledger-label">
                  Move to cheaper model at (%)
                </label>
                <input
                  id="whatif-apply-downgrade-pct"
                  data-testid="whatif-apply-downgrade-pct"
                  type="number"
                  min="50"
                  max="100"
                  step="5"
                  value={applyDowngradePct}
                  onChange={(e) => {
                    setApplyDowngradePct(e.target.value);
                    setApplyPreview(null);
                  }}
                  className="ledger-input font-mono-tabular"
                />
              </div>
            </div>

            <p className="text-small text-muted">
              Simulated monthly savings:{' '}
              <strong className="font-mono-tabular text-positive">
                {fmtMoney(result.monthlySavingsUsd)} / month
              </strong>{' '}
              using {targetEconomyModelName}.
            </p>

            {applyPreview ? (
              <div
                data-testid="whatif-dryrun-preview"
                className="space-y-2.5 border-t border-line pt-3 text-small"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-semibold text-ink">Impact preview</span>
                  <span
                    data-testid="whatif-affected-count"
                    className="font-mono-tabular font-semibold text-plot"
                  >
                    {pluralize(affectedPreviewCount, 'person', 'people')} affected
                  </span>
                </div>

                {(applyPreview.customCapsOverriddenCount ?? 0) > 0 ? (
                  <p className="text-small text-status-alert">
                    {pluralize(applyPreview.customCapsOverriddenCount ?? 0, 'person', 'people')}{' '}
                    currently have custom caps that will be replaced.
                  </p>
                ) : null}

                {applyPreview.sampleUsers && applyPreview.sampleUsers.length > 0 ? (
                  <ul className="divide-y divide-line border-t border-line">
                    {applyPreview.sampleUsers.slice(0, 5).map((u) => (
                      <li
                        key={u.userId}
                        className="flex items-baseline justify-between gap-3 py-1.5"
                      >
                        <span className="font-medium text-ink">{u.displayName}</span>
                        <span className="shrink-0 font-mono-tabular text-mid">
                          {u.currentMonthlyUncapped
                            ? 'No cap'
                            : fmtMoney(u.currentMonthlyUsdLimit)}{' '}
                          →{' '}
                          <strong className="text-ink">{fmtMoney(u.nextMonthlyUsdLimit)}</strong>
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-small text-muted">
                    No active people found in the selected scope.
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

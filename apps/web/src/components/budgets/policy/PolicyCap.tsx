import { RotateCcw } from 'lucide-react';
import { formatDisplayCurrency } from '../../../utils/format';
import { Segmented } from '../../ui/KpiTabs';
import { formatCapMoney } from '../budgetsUtils';
import type { PolicyForm, PolicyTarget } from './usePolicyForm';

function formatAllowancePair(
  dailyUsd: number | null,
  monthlyUsd: number,
  monthlyUncapped: boolean,
): string {
  const dayText = dailyUsd === null ? 'No daily cap' : `${formatCapMoney(dailyUsd)}/d`;
  if (monthlyUncapped || monthlyUsd <= 0) {
    return dayText;
  }
  return `${dayText} · ${formatCapMoney(monthlyUsd)}/mo`;
}

/**
 * For Org / BU / Team: Monthly pool ceiling (finance guardrail) + cascading per-developer daily defaults.
 * For User: Daily allowance first (Follow default vs Custom override) + optional collapsed monthly ceiling.
 */
export function PolicyCap({ form, target }: { form: PolicyForm; target: PolicyTarget }) {
  const {
    monthlyUsdLimit,
    setMonthlyUsdLimit,
    monthlyUncapped,
    setMonthlyUncapped,
    dailyUsdLimit,
    setDailyUsdLimit,
    allowanceSource,
    selectUserAllowanceMode,
    resetUserAllowanceToDefault,
    inheritedAllowance,
    memberDefaultMode,
    selectMemberDefaultMode,
    memberDailyUsdLimit,
    setMemberDailyUsdLimit,
    memberMonthlyUsdLimit,
    setMemberMonthlyUsdLimit,
    memberMonthlyUncapped,
    setMemberMonthlyUncapped,
    exceedsParent,
  } = form;

  const inheritedLabel = formatAllowancePair(
    inheritedAllowance.inheritedDailyUsdLimit,
    inheritedAllowance.inheritedMonthlyUsdLimit,
    inheritedAllowance.inheritedMonthlyUncapped,
  );

  if (target.scopeType === 'user') {
    const isInherited = allowanceSource === 'inherited';
    return (
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-body font-semibold text-ink">Personal daily allowance</h3>
          {!isInherited ? (
            <button
              type="button"
              data-testid="btn-reset-user-allowance"
              onClick={resetUserAllowanceToDefault}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <RotateCcw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Reset to default
            </button>
          ) : null}
        </div>

        <Segmented
          label="Personal allowance source"
          testId="policy-user-allowance-mode"
          value={allowanceSource}
          onChange={selectUserAllowanceMode}
          options={[
            {
              id: 'inherited',
              label: `Follow default (${inheritedLabel})`,
              testId: 'policy-user-mode-inherited',
            },
            {
              id: 'custom',
              label: 'Custom override',
              testId: 'policy-user-mode-custom',
            },
          ]}
        />

        {isInherited ? (
          <p
            data-testid="policy-inherited-summary"
            className="rounded-xl border border-accent-border bg-accent-subtle px-3.5 py-2.5 text-small text-ink"
          >
            Automatically inherits <strong className="font-mono-tabular font-semibold">{inheritedLabel}</strong> from{' '}
            <strong className="font-semibold">{inheritedAllowance.inheritedFromName}</strong>. Switch to Custom override to set an individual daily allowance.
          </p>
        ) : null}

        <div>
          <label htmlFor="policy-daily-limit" className="ledger-label">
            Daily allowance (USD)
          </label>
          <input
            id="policy-daily-limit"
            data-testid="policy-daily-limit"
            type="number"
            step="0.01"
            min="0"
            disabled={isInherited}
            placeholder="25"
            value={dailyUsdLimit}
            onChange={(e) => setDailyUsdLimit(e.target.value)}
            className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
          />
          <p className="ledger-hint">
            Resets every midnight. Set to $0 to pause new requests immediately, or leave blank for no daily limit.
          </p>
        </div>

        <details
          open={!monthlyUncapped}
          data-testid="policy-optional-monthly-ceiling"
          className="rounded-xl border border-line bg-paper/50 px-3.5 py-2.5"
        >
          <summary className="cursor-pointer select-none text-small font-medium text-mid hover:text-ink">
            Optional monthly personal ceiling
            {!monthlyUncapped && monthlyUsdLimit ? (
              <span className="ml-2 font-mono-tabular text-caption text-plot">
                (${monthlyUsdLimit}/mo)
              </span>
            ) : (
              <span className="ml-2 text-caption text-muted">(Off by default)</span>
            )}
          </summary>

          <div className="mt-3 space-y-3">
            <label className="inline-flex cursor-pointer items-center gap-2 text-small text-ink">
              <input
                id="policy-monthly-uncapped"
                type="checkbox"
                disabled={isInherited}
                checked={!monthlyUncapped}
                onChange={(e) => {
                  const enabled = e.target.checked;
                  setMonthlyUncapped(!enabled);
                  if (enabled && (!monthlyUsdLimit.trim() || monthlyUsdLimit === '0')) {
                    setMonthlyUsdLimit('200');
                  }
                }}
                className="rounded border-line accent-plot"
              />
              Set a separate monthly personal ceiling
            </label>

            {!monthlyUncapped ? (
              <div>
                <label htmlFor="policy-monthly-limit" className="ledger-label">
                  Monthly personal ceiling (USD)
                </label>
                <input
                  id="policy-monthly-limit"
                  data-testid="policy-monthly-limit"
                  type="number"
                  step="0.01"
                  min="0"
                  required={!monthlyUncapped && !isInherited}
                  disabled={monthlyUncapped || isInherited}
                  value={monthlyUsdLimit}
                  placeholder="200"
                  onChange={(e) => setMonthlyUsdLimit(e.target.value)}
                  className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
                />
                <p className="ledger-hint">
                  Applies in addition to the daily allowance and parent team/unit monthly pools.
                </p>
                {exceedsParent ? (
                  <p className="mt-1.5 text-small text-status-alert">
                    Above the parent pool of{' '}
                    {formatDisplayCurrency(target.parentLimitUsd ?? 0, { decimals: 0 })}. Requests
                    still stop at the parent pool.
                  </p>
                ) : null}
              </div>
            ) : (
              <p className="text-caption text-muted">
                No personal monthly cap. This developer is governed by their daily allowance and shared team/unit monthly pools.
              </p>
            )}
          </div>
        </details>
      </section>
    );
  }

  const scopeNoun =
    target.scopeType === 'org'
      ? 'company'
      : target.scopeType === 'bu'
        ? 'business unit'
        : 'team';

  return (
    <div className="space-y-6">
      <section className="space-y-4">
        <h3 className="text-body font-semibold text-ink">
          Monthly pool ceiling (finance guardrail)
        </h3>

        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label htmlFor="policy-monthly-limit" className="text-caption font-medium text-mid">
                Monthly pool ceiling (USD)
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-caption font-medium text-mid">
                <input
                  id="policy-monthly-uncapped"
                  type="checkbox"
                  checked={monthlyUncapped}
                  onChange={(e) => setMonthlyUncapped(e.target.checked)}
                  className="rounded border-line accent-plot"
                />
                Uncapped
              </label>
            </div>
            <input
              id="policy-monthly-limit"
              data-testid="policy-monthly-limit"
              type="number"
              step="0.01"
              min="0"
              required={!monthlyUncapped}
              disabled={monthlyUncapped}
              value={monthlyUncapped ? '' : monthlyUsdLimit}
              placeholder={monthlyUncapped ? 'Uncapped at this level' : '0.00'}
              onChange={(e) => setMonthlyUsdLimit(e.target.value)}
              className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
            />
            <p className="ledger-hint">
              {monthlyUncapped
                ? 'No shared pool cap at this level. Per-developer daily allowances still apply.'
                : 'Set to $0 to pause all new requests in this scope immediately.'}
            </p>
            {exceedsParent ? (
              <p className="mt-1.5 text-small text-status-alert">
                Above the parent cap of{' '}
                {formatDisplayCurrency(target.parentLimitUsd ?? 0, { decimals: 0 })}. Requests
                still stop at the parent cap.
              </p>
            ) : null}
          </div>

          <p className="pt-5 text-small text-mid">
            {target.scopeType === 'org'
              ? 'Shared monthly budget pool across every business unit.'
              : target.scopeType === 'bu'
                ? 'Shared monthly budget pool across every team in this business unit.'
                : 'Shared monthly budget pool across everyone in this team.'}
          </p>
        </div>
      </section>

      <section
        data-testid="policy-member-defaults"
        className="space-y-3.5 border-t border-line pt-5"
      >
        <div>
          <h3 className="text-body font-semibold text-ink">
            Default allowance for developers in this {scopeNoun}
          </h3>
          <p className="mt-0.5 text-caption text-muted">
            {target.scopeType === 'org'
              ? 'Applied automatically to inheriting developers across the company on save.'
              : `Overrides the parent daily allowance for developers in this ${scopeNoun} who follow defaults.`}
          </p>
        </div>

        {target.scopeType !== 'org' ? (
          <Segmented
            label={`Developer allowance mode for this ${scopeNoun}`}
            testId="policy-member-default-mode"
            value={memberDefaultMode}
            onChange={selectMemberDefaultMode}
            options={[
              {
                id: 'inherit',
                label: 'Inherit from parent',
                testId: 'policy-member-mode-inherit',
              },
              {
                id: 'custom',
                label: `Custom for this ${target.scopeType === 'bu' ? 'unit' : 'team'}`,
                testId: 'policy-member-mode-custom',
              },
            ]}
          />
        ) : null}

        {target.scopeType !== 'org' && memberDefaultMode === 'inherit' ? (
          <p
            data-testid="policy-member-inherit-summary"
            className="rounded-xl border border-line bg-paper/70 px-3.5 py-2.5 text-small text-mid"
          >
            Inherits <strong className="font-mono-tabular font-semibold text-ink">{inheritedLabel}</strong> from{' '}
            <strong className="font-semibold text-ink">{inheritedAllowance.inheritedFromName}</strong>.
          </p>
        ) : (
          <div className="space-y-3.5">
            <div>
              <label htmlFor="policy-member-daily-limit" className="ledger-label">
                Daily allowance (USD)
              </label>
              <input
                id="policy-member-daily-limit"
                data-testid="policy-member-daily-limit"
                type="number"
                step="0.01"
                min="0"
                placeholder="25"
                value={memberDailyUsdLimit}
                onChange={(e) => setMemberDailyUsdLimit(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                {target.scopeType === 'org'
                  ? 'Per-developer daily allowance across the company (resets at midnight).'
                  : 'Daily allowance per developer in this scope. Leave blank to inherit.'}
              </p>
            </div>

            <details
              open={!memberMonthlyUncapped}
              data-testid="policy-member-optional-monthly"
              className="rounded-xl border border-line bg-paper/50 px-3.5 py-2.5"
            >
              <summary className="cursor-pointer select-none text-small font-medium text-mid hover:text-ink">
                Optional monthly personal ceiling
                {!memberMonthlyUncapped && memberMonthlyUsdLimit ? (
                  <span className="ml-2 font-mono-tabular text-caption text-plot">
                    (${memberMonthlyUsdLimit}/mo)
                  </span>
                ) : (
                  <span className="ml-2 text-caption text-muted">(Off by default)</span>
                )}
              </summary>
              <div className="mt-3 space-y-2.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-small text-ink">
                  <input
                    id="policy-member-monthly-uncapped"
                    data-testid="policy-member-monthly-uncapped"
                    type="checkbox"
                    checked={!memberMonthlyUncapped}
                    onChange={(e) => {
                      const enabled = e.target.checked;
                      setMemberMonthlyUncapped(!enabled);
                      if (enabled && (!memberMonthlyUsdLimit.trim() || memberMonthlyUsdLimit === '0')) {
                        setMemberMonthlyUsdLimit('200');
                      }
                    }}
                    className="rounded border-line accent-plot"
                  />
                  Set a separate monthly personal ceiling
                </label>
                {!memberMonthlyUncapped ? (
                  <div>
                    <label
                      htmlFor="policy-member-monthly-limit"
                      className="ledger-label"
                    >
                      Monthly personal ceiling (USD)
                    </label>
                    <input
                      id="policy-member-monthly-limit"
                      data-testid="policy-member-monthly-limit"
                      type="number"
                      step="0.01"
                      min="0"
                      placeholder="200"
                      value={memberMonthlyUsdLimit}
                      onChange={(e) => setMemberMonthlyUsdLimit(e.target.value)}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                ) : null}
              </div>
            </details>
          </div>
        )}
      </section>
    </div>
  );
}

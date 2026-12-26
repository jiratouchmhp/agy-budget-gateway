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
  const monthText = monthlyUncapped ? 'Uncapped' : `${formatCapMoney(monthlyUsd)}/mo`;
  return `${dayText} · ${monthText}`;
}

/**
 * For Org / BU / Team: Monthly pool ceiling (finance guardrail) + cascading per-developer defaults.
 * For User: Follow inherited default vs Custom override + 1-click Reset to default.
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
          <h3 className="text-body font-semibold text-ink">Personal allowance</h3>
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
            <strong className="font-semibold">{inheritedAllowance.inheritedFromName}</strong>. Switch to Custom override to set individual caps.
          </p>
        ) : null}

        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label htmlFor="policy-monthly-limit" className="text-caption font-medium text-mid">
                Monthly cap (USD)
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-caption font-medium text-mid">
                <input
                  id="policy-monthly-uncapped"
                  type="checkbox"
                  disabled={isInherited}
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
              required={!monthlyUncapped && !isInherited}
              disabled={monthlyUncapped || isInherited}
              value={monthlyUncapped ? '' : monthlyUsdLimit}
              placeholder={monthlyUncapped ? 'Uncapped at this level' : '0.00'}
              onChange={(e) => setMonthlyUsdLimit(e.target.value)}
              className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
            />
            <p className="ledger-hint">
              {monthlyUncapped
                ? 'No monthly personal limit. Parent caps still apply.'
                : 'Set to $0 to pause all new requests immediately.'}
            </p>
            {exceedsParent ? (
              <p className="mt-1.5 text-small text-status-alert">
                Above the parent cap of{' '}
                {formatDisplayCurrency(target.parentLimitUsd ?? 0, { decimals: 0 })}. Requests
                still stop at the parent cap.
              </p>
            ) : null}
          </div>

          <div>
            <label htmlFor="policy-daily-limit" className="ledger-label">
              Daily cap (USD)
            </label>
            <input
              id="policy-daily-limit"
              data-testid="policy-daily-limit"
              type="number"
              step="0.01"
              min="0"
              disabled={isInherited}
              placeholder="No daily cap"
              value={dailyUsdLimit}
              onChange={(e) => setDailyUsdLimit(e.target.value)}
              className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
            />
            <p className="ledger-hint">Protects against runaway agent loops.</p>
          </div>
        </div>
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
                ? 'No shared pool cap at this level. Per-developer allowances still apply.'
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
              ? 'Optional finance guardrail across every business unit.'
              : target.scopeType === 'bu'
                ? 'Optional finance guardrail shared by every team in this business unit.'
                : 'Optional finance guardrail shared by everyone in this team.'}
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
              : `Overrides the parent default for developers in this ${scopeNoun} who follow defaults.`}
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
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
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
                placeholder="No daily cap"
                value={memberDailyUsdLimit}
                onChange={(e) => setMemberDailyUsdLimit(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">
                {target.scopeType === 'org'
                  ? 'Per-developer daily guardrail across the company.'
                  : 'Leave blank to inherit parent daily allowance.'}
              </p>
            </div>

            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <label
                  htmlFor="policy-member-monthly-limit"
                  className="text-caption font-medium text-mid"
                >
                  Monthly allowance (USD)
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-caption font-medium text-mid">
                  <input
                    id="policy-member-monthly-uncapped"
                    data-testid="policy-member-monthly-uncapped"
                    type="checkbox"
                    checked={memberMonthlyUncapped}
                    onChange={(e) => setMemberMonthlyUncapped(e.target.checked)}
                    className="rounded border-line accent-plot"
                  />
                  Uncapped
                </label>
              </div>
              <input
                id="policy-member-monthly-limit"
                data-testid="policy-member-monthly-limit"
                type="number"
                step="0.01"
                min="0"
                disabled={memberMonthlyUncapped}
                placeholder={memberMonthlyUncapped ? 'Uncapped' : '200'}
                value={memberMonthlyUncapped ? '' : memberMonthlyUsdLimit}
                onChange={(e) => setMemberMonthlyUsdLimit(e.target.value)}
                className="ledger-input font-mono-tabular disabled:bg-well disabled:text-muted"
              />
              <p className="ledger-hint">
                {target.scopeType === 'org'
                  ? 'Synced to all inheriting developers automatically.'
                  : 'Leave blank to inherit parent monthly allowance.'}
              </p>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}

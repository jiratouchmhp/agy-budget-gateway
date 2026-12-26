import { formatDisplayCurrency } from '../../../utils/format';
import type { PolicyForm, PolicyTarget } from './usePolicyForm';

/** The monthly cap, and the daily cap of a person. */
export function PolicyCap({ form, target }: { form: PolicyForm; target: PolicyTarget }) {
  const { monthlyUsdLimit, setMonthlyUsdLimit, monthlyUncapped, setMonthlyUncapped, dailyUsdLimit, setDailyUsdLimit, exceedsParent } = form;
  return (
    <section className="space-y-4">
      <h3 className="text-body font-semibold text-ink">Monthly cap</h3>

      <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label
              htmlFor="policy-monthly-limit"
              className="text-caption font-medium text-mid"
            >
              Monthly cap (USD)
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
              ? 'No limit at this level. Parent and child caps still apply.'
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

        {target.scopeType === 'user' ? (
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
              placeholder="No daily cap"
              value={dailyUsdLimit}
              onChange={(e) => setDailyUsdLimit(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
            <p className="ledger-hint">Protects against runaway agent loops.</p>
          </div>
        ) : (
          <p className="pt-5 text-small text-mid">
            {target.scopeType === 'org'
              ? 'Covers every business unit.'
              : target.scopeType === 'bu'
                ? 'Covers every team in this business unit.'
                : 'Shared by everyone in this team. Daily caps are set per user.'}
          </p>
        )}
      </div>
    </section>
  );
}

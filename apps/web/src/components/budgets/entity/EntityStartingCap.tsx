import type { EntityDrawerState, EntityForm } from './useEntityForm';

/** The first monthly cap, and a daily one for a person. */
export function EntityStartingCap({ form, state }: { form: EntityForm; state: NonNullable<EntityDrawerState> }) {
  const { monthlyUsdLimit, setMonthlyUsdLimit, dailyUsdLimit, setDailyUsdLimit, isEditMode } = form;
  return (
    <>
      {!isEditMode ? (
        <section className="space-y-3 border-t border-line pt-4">
          <h3 className="text-body font-semibold text-ink">Starting budget cap</h3>
          <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="entity-monthly-limit" className="ledger-label">
                Monthly cap (USD)
              </label>
              <input
                id="entity-monthly-limit"
                data-testid="entity-monthly-limit-input"
                type="number"
                step="1"
                min="0"
                value={monthlyUsdLimit}
                onChange={(e) => setMonthlyUsdLimit(e.target.value)}
                className="ledger-input font-mono-tabular"
              />
              <p className="ledger-hint">Can be adjusted any time.</p>
            </div>

            {state.kind === 'user' ? (
              <div>
                <label htmlFor="entity-daily-limit" className="ledger-label">
                  Daily cap (USD)
                </label>
                <input
                  id="entity-daily-limit"
                  type="number"
                  step="1"
                  min="0"
                  value={dailyUsdLimit}
                  onChange={(e) => setDailyUsdLimit(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
                <p className="ledger-hint">Protects against runaway agent loops.</p>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}
    </>
  );
}

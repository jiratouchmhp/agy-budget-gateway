import type { EntityDrawerState, EntityForm } from './useEntityForm';

/** Starting pool cap for organizations, units, and teams; new people inherit team or company defaults. */
export function EntityStartingCap({ form, state }: { form: EntityForm; state: NonNullable<EntityDrawerState> }) {
  const { monthlyUsdLimit, setMonthlyUsdLimit, isEditMode } = form;
  if (isEditMode) return null;

  if (state.kind === 'user') {
    return (
      <section
        data-testid="entity-inherited-allowance-note"
        className="rounded-xl border border-line bg-paper px-3.5 py-3 text-small text-mid"
      >
        <p className="font-medium text-ink">Default allowance</p>
        <p className="mt-0.5 text-caption text-muted">
          Follows team or company default allowance — customize in Budgets.
        </p>
      </section>
    );
  }

  return (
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
          <p className="ledger-hint">Can be adjusted any time in Budgets.</p>
        </div>
      </div>
    </section>
  );
}

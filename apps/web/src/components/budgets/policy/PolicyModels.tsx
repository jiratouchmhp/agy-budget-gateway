import { formatProviderLabel } from '../../../utils/format';
import type { PolicyForm } from './usePolicyForm';

/** Which models may be used. */
export function PolicyModels({ form }: { form: PolicyForm }) {
  const { restrictModels, setRestrictModels, allowedModelIds, setAllowedModelIds, enabledCatalogModels, activeAncestorConstraints, ancestorBlockedByMap, ancestorPermittedModelIds, effectiveAllowedModelIds, toggleAllowedModel } = form;
  return (
    <section
      className="space-y-3 border-t border-line pt-5"
      data-testid="policy-model-allowlist"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-body font-semibold text-ink">Allowed models</h3>
        <div className="inline-flex rounded-lg border border-line bg-well p-0.5 text-caption">
          <button
            type="button"
            id="policy-allowlist-inherit"
            aria-pressed={!restrictModels}
            onClick={() => setRestrictModels(false)}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
              !restrictModels ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
            }`}
          >
            Inherit from parent
          </button>
          <button
            type="button"
            id="policy-allowlist-restrict"
            aria-pressed={restrictModels}
            onClick={() => {
              setRestrictModels(true);
              if (allowedModelIds.length === 0) {
                setAllowedModelIds(
                  ancestorPermittedModelIds.length > 0
                    ? ancestorPermittedModelIds
                    : enabledCatalogModels.map((m) => m.modelId),
                );
              }
            }}
            className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
              restrictModels ? 'bg-card text-ink shadow-xs' : 'text-muted hover:text-ink'
            }`}
          >
            Choose models
          </button>
        </div>
      </div>

      {!restrictModels ? (
        <p className="text-small text-mid">
          Uses every model enabled for the organization and parent levels.
        </p>
      ) : (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                setAllowedModelIds(
                  enabledCatalogModels
                    .filter((m) => m.provider === 'google')
                    .map((m) => m.modelId),
                )
              }
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Google only
            </button>
            <button
              type="button"
              onClick={() =>
                setAllowedModelIds(
                  enabledCatalogModels
                    .filter((m) => m.tier === 'flash' || m.tier === 'flash_lite')
                    .map((m) => m.modelId),
                )
              }
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Economy models only
            </button>
            <button
              type="button"
              onClick={() => setAllowedModelIds(enabledCatalogModels.map((m) => m.modelId))}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Select all
            </button>
          </div>

          <div className="grid grid-cols-1 gap-1.5 rounded-xl border border-line bg-card p-2.5 sm:grid-cols-2">
            {enabledCatalogModels.map((m) => {
              const checked = allowedModelIds.includes(m.modelId);
              const blockedByAncestors = ancestorBlockedByMap.get(m.modelId);
              return (
                <label
                  key={m.modelId}
                  title={
                    blockedByAncestors
                      ? `Restricted above by ${blockedByAncestors.join(', ')}`
                      : undefined
                  }
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-small transition-colors hover:bg-surface-hover"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleAllowedModel(m.modelId)}
                    className="rounded border-line accent-plot"
                  />
                  <span className="min-w-0 flex-1 text-small font-medium text-ink">
                    {m.displayName}
                    {m.lifecycleStatus === 'pilot' ? (
                      <span className="ml-1.5 text-caption font-normal text-plot">Pilot</span>
                    ) : m.lifecycleStatus === 'deprecated' ? (
                      <span className="ml-1.5 text-caption font-normal text-warn">Deprecated</span>
                    ) : null}
                  </span>
                  {blockedByAncestors ? (
                    <span className="shrink-0 text-caption font-medium text-status-alert">
                      Restricted by parent
                    </span>
                  ) : (
                    <span className="shrink-0 text-caption text-muted">
                      {formatProviderLabel(m.provider)}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        </div>
      )}

      <div
        data-testid="policy-effective-models-summary"
        className="space-y-1.5 text-small text-mid"
      >
        <p className="text-caption font-medium text-muted">
          Effective models: {effectiveAllowedModelIds.length} of {enabledCatalogModels.length}{' '}
          enabled
        </p>
        {activeAncestorConstraints.length > 0 ? (
          <p className="text-caption text-status-alert">
            Limited by parent rules:{' '}
            {activeAncestorConstraints
              .map((a) => `${a.scopeLabel} (${a.allowedModels.length})`)
              .join(', ')}
          </p>
        ) : null}
        {enabledCatalogModels.length > 0 && effectiveAllowedModelIds.length === 0 ? (
          <p className="text-small font-medium text-status-blocked">
            No models overlap with the parent allowlist. All requests will be blocked until at
            least one model is shared.
          </p>
        ) : null}
      </div>
    </section>
  );
}

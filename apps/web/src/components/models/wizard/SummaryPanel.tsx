import { formatModelRate, formatProviderLabel, formatTierLabel, pluralize } from '../../../utils/format';
import { Chip, IconTile } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { STATE_ICON } from './CheckStep';
import { FORMAT_LABEL, SOURCE_LABEL } from './constants';
import { priceOf } from './logic';
import { Facts } from './parts';
import type { ModelWizard } from './useModelWizard';

export function accessLabel({ form }: ModelWizard): string {
  if (form.lifecycleStatus === 'pilot') return `Pilot (${pluralize(form.pilotTeamIds.length, 'team')})`;
  return form.lifecycleStatus === 'active' ? 'All users' : 'Draft (disabled)';
}

export function cheaperLabel({ form, existingModels }: ModelWizard): string {
  const id = form.downgradeTarget.trim();
  if (!id) return 'Lowest-cost active model';
  return existingModels.find((m) => m.modelId === id)?.displayName ?? id;
}

/** Three small columns: input, cached and output price against each other. */
function PriceColumns({ values }: { values: readonly [number, number, number] }) {
  const max = Math.max(...values);
  const colors = ['var(--viz-1)', 'var(--heat-2)', 'var(--viz-2)'];
  return (
    <span aria-hidden="true" className="flex h-6 items-end gap-[3px]">
      {values.map((v, i) => (
        <span
          key={colors[i]}
          style={{ height: `${max > 0 ? Math.max(8, (100 * v) / max) : 8}%`, background: colors[i] }}
          className="w-3 rounded-t-[3px] transition-[height] duration-300"
        />
      ))}
    </span>
  );
}

/** The model so far, next to steps 2 to 5. */
export function SummaryPanel({ wizard }: { wizard: ModelWizard }) {
  const { form, external, credential, check } = wizard;
  const prices = [priceOf(form.inputUsd), priceOf(form.cachedUsd), priceOf(form.outputUsd)] as const;
  const { summary, state } = check;
  return (
    <aside
      data-testid="model-wizard-live-summary"
      aria-label="Model configuration summary"
      className="anim-rise overflow-hidden rounded-2xl border border-line bg-card shadow-[var(--elevation-card)] lg:sticky lg:top-0"
    >
      <div className="flex items-center gap-3 border-b border-line bg-paper px-4 py-3.5">
        <VendorMark provider={form.provider} size={38} />
        <div className="min-w-0">
          <p className="text-body font-semibold break-words text-secondary-ink">
            {form.displayName.trim() || 'New model'}
          </p>
          <p className="font-mono-tabular text-caption break-all text-muted">{form.modelId.trim() || 'No ID yet'}</p>
        </div>
      </div>

      <div data-testid="wizard-summary-preflight-gate" className="border-b border-line px-4 py-3">
        <div className="flex items-start gap-2.5">
          <IconTile
            icon={STATE_ICON[state]}
            tone={summary.tone}
            size="sm"
            className={state === 'running' ? '[&>svg]:animate-spin' : undefined}
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-h-7 items-center justify-between gap-2">
              <span className="text-small font-semibold text-ink">Checks</span>
              <Chip tone={summary.tone}>{summary.chip}</Chip>
            </div>
            <p className="text-caption text-mid">
              {summary.title}. <span className="font-mono-tabular">{summary.detail}</span>
            </p>
          </div>
        </div>
      </div>

      <div className="border-b border-line px-4 py-3">
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            <p className="text-caption text-muted">Pricing per 1M tokens</p>
            <p className="font-mono-tabular text-small font-semibold text-ink">
              {formatModelRate(prices[0])} in, {formatModelRate(prices[2])} out
            </p>
            <p className="font-mono-tabular text-caption text-mid">{formatModelRate(prices[1])} cached</p>
          </div>
          <PriceColumns values={prices} />
        </div>
      </div>

      <div className="px-4 py-3">
        <Facts
          items={[
            { label: 'Runs on', value: SOURCE_LABEL[form.sourceChoice] },
            external
              ? {
                  label: 'Key',
                  value:
                    form.provider === 'custom_openai' && form.allowKeylessAuth
                      ? 'Keyless (VPC)'
                      : (credential?.name ?? 'None chosen'),
                }
              : { label: 'Region', value: form.vertexLocation || 'global' },
            { label: 'Type', value: `${formatProviderLabel(form.provider)}, ${formatTierLabel(form.tier)}` },
            { label: 'Format', value: FORMAT_LABEL[form.wireProtocol] },
            { label: 'Fallback model', value: cheaperLabel(wizard) },
            { label: 'Access', value: accessLabel(wizard) },
          ]}
        />
      </div>
    </aside>
  );
}

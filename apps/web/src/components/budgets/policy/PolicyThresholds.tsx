import { cn } from '../../../utils/cn';
import { formatCapMoney } from '../budgetsUtils';
import type { PolicyForm } from './usePolicyForm';

const PRESETS = [
  { label: 'Standard', values: ['70', '85', '90', '100'] },
  { label: 'Early downgrade', values: ['60', '75', '80', '100'] },
  { label: 'Alert and hard stop', values: ['80', '95', '100', '100'] },
];

const MODES = [
  { id: 'enforce', label: 'Enforce', on: 'text-ink' },
  { id: 'shadow', label: 'Monitor only', on: 'text-status-alert' },
] as const;

/** At which share of the cap alerts, downgrade, and hard stop trigger. */
export function PolicyThresholds({ form }: { form: PolicyForm }) {
  const { alertPct1, setAlertPct1, alertPct2, setAlertPct2, downgradePct, setDowngradePct, hardStopPct, setHardStopPct } = form;
  const { enforcementMode, setEnforcementMode, monthlyUncapped, previewEffectiveLimit } = form;
  const fields = [
    { id: 'policy-alert1', label: 'First alert', value: alertPct1, set: setAlertPct1, color: 'var(--warn-fill)' },
    { id: 'policy-alert2', label: 'Second alert', value: alertPct2, set: setAlertPct2, color: 'var(--warn-fill)' },
    { id: 'policy-downgrade', label: 'Downgrade', value: downgradePct, set: setDowngradePct, color: 'var(--hot-fill)' },
    { id: 'policy-hardstop', label: 'Hard stop', value: hardStopPct, set: setHardStopPct, color: 'var(--bad-fill)' },
  ];
  return (
    <section className="space-y-3 border-t border-line pt-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-body font-semibold text-ink">Budget thresholds (% of cap)</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          {PRESETS.map((p) => (
            <button key={p.label} type="button" onClick={() => fields.forEach((f, i) => f.set(p.values[i]))} className="ledger-btn-secondary ledger-btn-sm">
              {p.label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {fields.map((f) => (
          <div key={f.id}>
            <label htmlFor={f.id} className="ledger-label flex items-center gap-1.5 whitespace-nowrap">
              <span aria-hidden="true" style={{ background: f.color }} className="size-2 shrink-0 rounded-[3px]" />
              {f.label}
            </label>
            <input id={f.id} type="number" min="1" max="100" value={f.value} onChange={(e) => f.set(e.target.value)} className="ledger-input font-mono-tabular" />
            {!monthlyUncapped && previewEffectiveLimit > 0 && Number(f.value) > 0 ? (
              <p className="ledger-hint font-mono-tabular">{formatCapMoney((previewEffectiveLimit * Number(f.value)) / 100)}</p>
            ) : null}
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1" data-testid="policy-enforcement-mode">
        <span className="text-small font-medium text-ink">Enforcement mode</span>
        <div role="radiogroup" aria-label="Enforcement mode" className="inline-flex rounded-[10px] bg-well p-[3px] text-small">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              id={`policy-mode-${m.id}`}
              data-testid={`policy-mode-${m.id}`}
              role="radio"
              aria-checked={enforcementMode === m.id}
              onClick={() => setEnforcementMode(m.id)}
              className={cn(
                'min-h-10 rounded-[7px] px-3 font-medium transition-colors sm:min-h-7',
                enforcementMode === m.id ? `bg-card shadow-xs dark:bg-line-strong ${m.on}` : 'text-mid hover:text-ink',
              )}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>
      <p className="text-small text-mid">
        {enforcementMode === 'shadow'
          ? 'Logs threshold breaches without downgrading or blocking requests.'
          : 'Routes requests to economy models at the downgrade threshold, then blocks new requests at the hard stop.'}
      </p>
    </section>
  );
}

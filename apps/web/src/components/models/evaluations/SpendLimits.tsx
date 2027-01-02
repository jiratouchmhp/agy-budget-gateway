import { useRef, useState } from 'react';
import { Settings2 } from 'lucide-react';
import { EVAL_ABSOLUTE_MAX_BUDGET_USD } from '@agy/shared';
import { updateOpsSettings } from '../../../api/client';
import { useDisplayCurrency } from '../../../session';
import { useToast } from '../../ToastProvider';
import { Popover } from '../../ui/Popover';
import { MIN_RUN_BUDGET_USD } from './launcherModel';
import { usdShort } from './evalModel';

/** The organization's spend caps for one run. Only for people who manage settings. */
export function SpendLimits({
  defaultUsd,
  maxUsd,
  onSaved,
}: {
  defaultUsd: number;
  maxUsd: number;
  onSaved: (caps: { defaultUsd: number; maxUsd: number }) => void;
}) {
  useDisplayCurrency();
  const { pushToast } = useToast();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [usual, setUsual] = useState('');
  const [most, setMost] = useState('');
  const [saving, setSaving] = useState(false);
  const usualUsd = Number(usual);
  const mostUsd = Number(most);
  const valid =
    usualUsd >= MIN_RUN_BUDGET_USD && mostUsd >= usualUsd && mostUsd <= EVAL_ABSOLUTE_MAX_BUDGET_USD;

  function toggle() {
    setUsual(String(defaultUsd));
    setMost(String(maxUsd));
    setOpen((was) => !was);
  }

  async function save() {
    setSaving(true);
    try {
      const saved = await updateOpsSettings({
        evalDefaultMaxBudgetUsd: usualUsd,
        evalHardMaxBudgetUsd: mostUsd,
      });
      onSaved({
        defaultUsd: saved.evalDefaultMaxBudgetUsd ?? usualUsd,
        maxUsd: saved.evalHardMaxBudgetUsd ?? mostUsd,
      });
      setOpen(false);
      pushToast({ variant: 'success', title: 'Spend caps saved' });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not save the spend caps',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button
        ref={button}
        type="button"
        data-testid="btn-eval-budget-settings"
        aria-expanded={open}
        onClick={toggle}
        className="ledger-btn-secondary"
      >
        <Settings2 className="size-3.5" aria-hidden="true" />
        Spend caps
      </button>
      {open ? (
        <Popover anchor={button} align="right" onClose={() => setOpen(false)} className="w-[280px] p-4">
          <div className="space-y-3" data-testid="eval-budget-settings-popover">
            <p className="text-body font-semibold text-secondary-ink">Spend caps for one run</p>
            {[
              { label: 'Usual cap (USD)', value: usual, set: setUsual, id: 'popover-eval-default-cap' },
              { label: 'Highest cap (USD)', value: most, set: setMost, id: 'popover-eval-hard-cap' },
            ].map((f) => (
              <label key={f.id} className="block">
                <span className="ledger-label">{f.label}</span>
                <input
                  type="number"
                  data-testid={f.id}
                  min={MIN_RUN_BUDGET_USD}
                  max={EVAL_ABSOLUTE_MAX_BUDGET_USD}
                  step="1"
                  value={f.value}
                  onChange={(e) => f.set(e.target.value)}
                  className="ledger-input font-mono-tabular"
                />
              </label>
            ))}
            {!valid ? (
              <p className="text-caption text-warn">
                Use {usdShort(MIN_RUN_BUDGET_USD)} to {usdShort(EVAL_ABSOLUTE_MAX_BUDGET_USD)}, with the highest cap at
                least as large as the usual one.
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setOpen(false)} className="ledger-btn-secondary ledger-btn-sm">
                Close
              </button>
              <button
                type="button"
                data-testid="btn-save-eval-caps-popover"
                aria-busy={saving}
                disabled={saving || !valid}
                onClick={() => void save()}
                className="ledger-btn-primary ledger-btn-sm"
              >
                Save
              </button>
            </div>
          </div>
        </Popover>
      ) : null}
    </>
  );
}

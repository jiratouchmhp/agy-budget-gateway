import { useEffect, useState } from 'react';
import {
  describeBudgetLimits,
  peopleByLimit,
  type BudgetLimitRule,
  type BudgetLimitsResponse,
} from '@agy/shared';
import { Gauge, Users } from 'lucide-react';
import { updateBudgetLimits } from '../../api/budgetLimits';
import { ApiError } from '../../api/client';
import { cn } from '../../utils/cn';
import { useUnsavedChangesGuard } from '../settings/SettingsShared';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { LoadError, Skeleton } from '../ui/Page';
import { LIMITS, LimitBar, clampLimit, type LimitKey } from './LimitBar';

const inWords = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const same = (a: BudgetLimitRule, b: BudgetLimitRule) => LIMITS.every((l) => a[l.key] === b[l.key]);

/** A number field that waits until the person has finished typing, so "8" on the way to "85" moves nothing. */
function LimitField({ id, name, color, value, onCommit }: { id: LimitKey; name: string; color: string; value: number; onCommit: (n: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Number(text);
    if (text.trim() && Number.isFinite(n)) onCommit(n);
    setText(String(value));
  };
  return (
    <label className="flex items-center gap-2 text-small text-mid">
      <span aria-hidden="true" style={{ background: color }} className="size-[9px] rounded-[3px]" />
      {name}
      <span className="relative">
        <input
          type="number"
          inputMode="numeric"
          min={1}
          max={100}
          data-testid={`limit-field-${id}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && commit()}
          className="ledger-input w-[76px] [appearance:textfield] pr-7 font-mono-tabular [&::-webkit-inner-spin-button]:appearance-none"
        />
        <span aria-hidden="true" className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted">
          %
        </span>
      </span>
    </label>
  );
}

export function BudgetLimitsCard({
  data,
  error,
  onRetry,
  onSaved,
  canEdit,
  watchOnly,
  cheaperOn,
}: {
  data: BudgetLimitsResponse | null;
  error: string | null;
  onRetry: () => void;
  onSaved: (next: BudgetLimitsResponse) => Promise<void> | void;
  canEdit: boolean;
  watchOnly: boolean;
  cheaperOn: boolean;
}) {
  const { pushToast } = useToast();
  const [draft, setDraft] = useState<BudgetLimitRule | null>(null);
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(data?.rule ?? null), [data?.rule]);

  const rule = draft ?? data?.rule ?? null;
  const dirty = Boolean(data && rule && !same(rule, data.rule));
  useUnsavedChangesGuard(canEdit && dirty);

  async function save() {
    if (!data || !rule) return;
    setSaving(true);
    try {
      const next = await updateBudgetLimits({ ...rule, expected: data.rule });
      setAsking(false);
      await onSaved(next);
      pushToast({
        variant: 'success',
        title: 'Budget limits saved',
        description: `They now apply to ${inWords(next.changed.people, 'person', 'people')} and take effect within 15 seconds.`,
      });
    } catch (err) {
      setAsking(false);
      const stale = err instanceof ApiError && err.status === 409;
      pushToast({
        variant: stale ? 'warning' : 'error',
        title: stale ? 'Limits changed elsewhere' : 'Could not save the limits',
        description: stale ? 'Loaded the latest limits so nothing is overwritten.' : err instanceof Error ? err.message : 'Save failed.',
      });
      if (stale) onRetry();
    } finally {
      setSaving(false);
    }
  }

  const counts = data && rule ? peopleByLimit(data, rule) : null;
  const cheaperName = cheaperOn ? 'Cheaper model' : 'Cheaper model (off)';
  const stopName = watchOnly ? 'Stop (off)' : 'Stop';

  return (
    <Card
      icon={Gauge}
      title="Budget limits"
      finding={data && rule ? describeBudgetLimits(data, rule) : null}
      testId="budget-limits-card"
      info="Drag a marker, use the arrow keys, or type a number. The figures on the bar are people today, by how much of their own cap they used. A change reaches every unit, team and person whose budget follows these limits. Budgets with their own limits keep them. New budgets start at 70, 90 and 100%."
      action={
        <>
          {watchOnly ? <Chip tone="warn">Watch only</Chip> : null}
          {canEdit && dirty ? (
            <button type="button" onClick={() => data && setDraft(data.rule)} className="ledger-btn-secondary">
              Discard
            </button>
          ) : null}
          {canEdit ? (
            <button
              type="button"
              data-testid="save-budget-limits"
              disabled={!dirty}
              onClick={() => setAsking(true)}
              className="ledger-btn-primary"
            >
              Save
            </button>
          ) : null}
        </>
      }
    >
      {error && !data ? (
        <LoadError what="Budget limits" detail={error} onRetry={onRetry} />
      ) : !data || !rule || !counts ? (
        <Skeleton className={canEdit ? 'h-[176px]' : 'h-[116px]'} />
      ) : (
        <>
          <LimitBar
            rule={rule}
            counts={[counts.fine, counts.told, counts.cheaper, counts.stopped]}
            stopName={stopName}
            cheaperName={cheaperName}
            onChange={canEdit ? (key, value) => setDraft({ ...rule, [key]: value }) : undefined}
          />
          {canEdit ? (
            <div className="mt-4 flex flex-wrap items-center gap-x-7 gap-y-3 border-t border-line pt-3.5">
              {LIMITS.map((l) => (
                <LimitField
                  key={l.key}
                  id={l.key}
                  name={l.name}
                  color={l.color}
                  value={rule[l.key]}
                  onCommit={(n) => setDraft({ ...rule, [l.key]: clampLimit(rule, l.key, n) })}
                />
              ))}
              {data.own.people + data.own.teams + data.own.units > 0 ? (
                <span className="text-small text-muted sm:ml-auto">
                  {inWords(data.own.people + data.own.teams + data.own.units, 'budget')} with other limits
                </span>
              ) : null}
            </div>
          ) : null}
        </>
      )}
      {asking && data && rule ? (
        <LimitsDialog
          data={data}
          rule={rule}
          names={['Fine', 'Told', cheaperName, stopName]}
          saving={saving}
          onClose={() => setAsking(false)}
          onSave={() => void save()}
        />
      ) : null}
    </Card>
  );
}

/** Says who is affected before anything is saved. */
function LimitsDialog({
  data,
  rule,
  names,
  saving,
  onClose,
  onSave,
}: {
  data: BudgetLimitsResponse;
  rule: BudgetLimitRule;
  names: readonly string[];
  saving: boolean;
  onClose: () => void;
  onSave: () => void;
}) {
  const now = Object.values(peopleByLimit(data, data.rule));
  const next = Object.values(peopleByLimit(data, rule));
  const own = data.own.people + data.own.teams + data.own.units;
  const froms = [null, ...LIMITS.map((l) => l.key)] as const;
  const colors = ['var(--viz-1)', ...LIMITS.map((l) => l.color)];
  return (
    <Dialog
      title="Change the limits for everyone?"
      icon={Users}
      tone={next[2] + next[3] > now[2] + now[3] ? 'warn' : 'blue'}
      size="lg"
      busy={saving}
      onClose={onClose}
      testId="budget-limits-confirm"
      footer={
        <>
          <button type="button" disabled={saving} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button type="button" data-testid="confirm-budget-limits" disabled={saving} aria-busy={saving} onClick={onSave} className="ledger-btn-primary">
            {saving ? 'Saving…' : 'Save limits'}
          </button>
        </>
      }
    >
      <p className="text-body text-mid">
        This changes the budgets of <b className="font-semibold text-ink">{inWords(data.follow.people, 'person', 'people')}</b>,{' '}
        {inWords(data.follow.teams, 'team')}, {inWords(data.follow.units, 'unit')} and the organization.
        {own > 0 ? ` ${inWords(own, 'budget')} with other limits ${own === 1 ? 'keeps its' : 'keep their'} own.` : ''}
        {data.peopleWithoutCap > 0
          ? ` ${inWords(data.peopleWithoutCap, 'person', 'people')} without a personal cap ${data.peopleWithoutCap === 1 ? 'follows' : 'follow'} the budget of the team.`
          : ''}
      </p>
      <table data-testid="budget-limits-effect" className="mt-4 w-full text-small">
        <thead>
          <tr className="text-left text-muted">
            <th scope="col" className="pb-2 font-medium">People today</th>
            <th scope="col" className="pb-2 text-right font-medium">From</th>
            <th scope="col" className="pb-2 text-right font-medium">Now</th>
            <th scope="col" className="pb-2 text-right font-medium">After</th>
          </tr>
        </thead>
        <tbody className="font-mono-tabular">
          {names.map((name, i) => {
            const key = froms[i];
            const moved = key !== null && data.rule[key] !== rule[key];
            return (
              <tr key={name} className="border-t border-line">
                <th scope="row" className="py-2.5 text-left font-sans font-medium text-ink">
                  <span className="flex items-center gap-2">
                    <span aria-hidden="true" style={{ background: colors[i] }} className="size-[9px] rounded-[3px]" />
                    {name}
                  </span>
                </th>
                <td className="py-2.5 text-right text-mid">
                  {key === null ? '0%' : moved ? <><s className="text-muted">{data.rule[key]}%</s> <b className="font-semibold text-ink">{rule[key]}%</b></> : `${rule[key]}%`}
                </td>
                <td className="py-2.5 text-right text-mid">{now[i].toLocaleString('en-US')}</td>
                <td className={cn('py-2.5 text-right font-semibold', next[i] === now[i] ? 'text-mid' : 'text-ink')}>
                  {next[i].toLocaleString('en-US')}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Dialog>
  );
}

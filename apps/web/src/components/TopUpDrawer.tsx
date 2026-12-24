import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { User, Users, Building2, type LucideIcon } from 'lucide-react';
import type { TopUpScopeType, UserRole } from '@agy/shared';
import { applyEmergencyTopUp, createTopUp, getPortalMe } from '../api/client';
import { PORTAL_COPY, fill, type PortalLocale } from '../i18n/portalCopy';
import { cn } from '../utils/cn';
import { formatDisplayCurrency, formatUsdSubtitle } from '../utils/format';
import { myTopUpScopes } from './me/topUpTargets';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';
import { BudgetPreview } from './topup/BudgetPreview';
import { requestScope, type TopUpDrawerTarget, type TopUpScopeOption } from './topup/types';
import { whyNoTopUp } from './topup/whyNot';
import { formatMoney } from './viz';

export type { TopUpDrawerTarget, TopUpScopeOption } from './topup/types';

const FIRST_AMOUNT: Record<TopUpScopeType, string> = { user: '100', team: '500', bu: '1500' };
const AMOUNTS = ['50', '100', '250', '500'];
const DAYS = ['1', '3', '7', '14', '30'];
const SCOPES: Array<{ id: TopUpScopeType; icon: LucideIcon; word: 'scopeUser' | 'scopeTeam' | 'scopeBu' }> = [
  { id: 'user', icon: User, word: 'scopeUser' },
  { id: 'team', icon: Users, word: 'scopeTeam' },
  { id: 'bu', icon: Building2, word: 'scopeBu' },
];

interface TopUpDrawerProps {
  target: TopUpDrawerTarget | null;
  userRole?: UserRole | null;
  currentUserId?: string | null;
  currentBuId?: string | null;
  /** The console is in English. My usage passes the language chosen there. */
  locale?: PortalLocale;
  onClose: () => void;
  onCompleted: () => void;
}

/** Gives extra budget for a while, or asks an approver for it. */
export function TopUpDrawer({ target, userRole = null, currentUserId = null, currentBuId = null, locale = 'en', onClose, onCompleted }: TopUpDrawerProps) {
  const { pushToast } = useToast();
  const copy = PORTAL_COPY[locale];
  const t = copy.topUp;
  const money = (usd: number) => (locale === 'th' ? formatMoney(usd).replace(/^under /, 'ไม่ถึง ') : formatMoney(usd));
  const daysText = (n: number) => (n === 1 ? t.dayOne : fill(t.dayMany, { n }));

  const [scopeType, setScopeType] = useState<TopUpScopeType>('user');
  const [fetched, setFetched] = useState<TopUpScopeOption[]>([]);
  const [amount, setAmount] = useState('100');
  const [amountTouched, setAmountTouched] = useState(false);
  const [days, setDays] = useState('7');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) return;
    const first = requestScope(target.scopeType);
    setScopeType(first);
    setAmount(FIRST_AMOUNT[first]);
    setAmountTouched(false);
    setDays('7');
    setReason('');
    setError(null);
    setFetched([]);
    if (target.mode !== 'request' || target.availableScopes?.length) return;
    let active = true;
    // Without this answer the drawer still works for the budget it was opened on.
    getPortalMe(target.requesterUserId)
      .then((me) => active && setFetched(myTopUpScopes(me)))
      .catch(() => null);
    return () => {
      active = false;
    };
  }, [target]);

  const options = useMemo<TopUpScopeOption[]>(() => {
    if (target?.mode !== 'request') return [];
    const known = target.availableScopes?.length ? target.availableScopes : fetched;
    const own = requestScope(target.scopeType);
    const all = known.some((o) => o.scopeType === own) ? known : [...known, { ...target, scopeType: own }];
    return SCOPES.flatMap(({ id }) => all.find((o) => o.scopeType === id) ?? []);
  }, [target, fetched]);

  const isRequest = target?.mode === 'request';
  const chosen = isRequest ? (options.find((o) => o.scopeType === scopeType) ?? options[0]) : null;
  const budget = chosen ? { ...target, ...chosen } : target;
  const why = whyNoTopUp(target, { role: userRole, userId: currentUserId, buId: currentBuId }, t);
  const parsed = Number(amount);
  const extraUsd = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  const parsedDays = Math.round(Number(days));

  function pickScope(next: TopUpScopeType) {
    setScopeType(next);
    if (!amountTouched) setAmount(FIRST_AMOUNT[next]);
  }

  function pickAmount(next: string) {
    setAmount(next);
    setAmountTouched(true);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!target) return;
    if (why) return setError(why);
    if (extraUsd <= 0) return setError(t.errAmount);
    if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 31) return setError(t.errDays);
    setError(null);
    setSaving(true);
    const said = { amount: money(extraUsd), days: daysText(parsedDays), name: target.scopeName };
    try {
      if (chosen) {
        await createTopUp({
          requesterUserId: target.requesterUserId,
          scopeType: chosen.scopeType,
          scopeId: chosen.scopeId,
          requestedUsd: extraUsd,
          durationDays: parsedDays,
          justification: reason.trim(),
        });
        pushToast({ variant: 'success', title: t.sentTitle, description: fill(t.sentDetail, said) });
      } else {
        await applyEmergencyTopUp({
          scopeType: target.scopeType,
          scopeId: target.scopeId,
          amountUsd: extraUsd,
          durationDays: parsedDays,
          reason: reason.trim() || t.gaveReason,
        });
        pushToast({ variant: 'success', title: fill(t.gaveTitle, said), description: fill(t.gaveDetail, said) });
      }
      onCompleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.errSave);
    } finally {
      setSaving(false);
    }
  }

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={isRequest ? t.requestTitle : fill(t.emergencyTitle, { name: target?.scopeName ?? '' })}
      subtitle={isRequest ? t.requestSubtitle : t.emergencySubtitle}
      testId="topup-drawer"
      footer={
        <>
          <button type="button" id="topup-drawer-cancel" onClick={onClose} className="ledger-btn-secondary" disabled={saving}>
            {copy.common.cancel}
          </button>
          {userRole !== 'finops_viewer' && userRole !== 'security_auditor' ? (
            <button
              type="submit"
              form="topup-drawer-form"
              id="topup-drawer-submit"
              data-testid="topup-drawer-submit"
              className="ledger-btn-primary"
              aria-busy={saving || undefined}
              disabled={saving || Boolean(why)}
            >
              {saving ? t.saving : fill(isRequest ? t.askButton : t.giveButton, { amount: money(extraUsd) })}
            </button>
          ) : null}
        </>
      }
    >
      {target && budget ? (
        <form id="topup-drawer-form" onSubmit={(e) => void submit(e)} className="space-y-5">
          {why ? (
            <p role="alert" data-testid="topup-drawer-sod-block" className="rounded-xl border border-status-alert-border bg-warn-soft px-3.5 py-2.5 text-small text-warn">
              {why}
            </p>
          ) : null}
          {error ? (
            <p role="alert" data-testid="topup-drawer-error" className="rounded-xl border border-status-blocked-border bg-bad-soft px-3.5 py-2.5 text-small text-bad">
              {error}
            </p>
          ) : null}

          {options.length > 0 ? (
            <section data-testid="topup-scope-selector">
              <span className="ledger-label">{t.whichBudget}</span>
              <div role="radiogroup" aria-label={t.whichBudget} className="grid grid-cols-3 gap-2">
                {SCOPES.map(({ id, icon: Icon, word }) => {
                  const option = options.find((o) => o.scopeType === id);
                  if (!option) return null;
                  const on = chosen?.scopeType === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      id={`topup-scope-${id}`}
                      data-testid={`topup-scope-${id}`}
                      role="radio"
                      aria-checked={on}
                      onClick={() => pickScope(id)}
                      className={cn(
                        'min-w-0 rounded-xl border px-3 py-2.5 text-left transition-colors',
                        on ? 'border-plot bg-accent-subtle shadow-[inset_0_0_0_1px_var(--plot)]' : 'border-line bg-card hover:border-line-strong hover:bg-row-hover',
                      )}
                    >
                      <span className="flex items-center gap-1.5 text-small font-semibold text-ink">
                        <Icon className={cn('size-4 shrink-0', on ? 'text-plot' : 'text-muted')} strokeWidth={1.75} aria-hidden="true" />
                        <span className="min-w-0">{t[word]}</span>
                      </span>
                      <span title={option.scopeName} className="mt-0.5 block truncate text-caption text-mid">
                        {option.scopeName}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}

          <BudgetPreview name={budget.scopeName ?? target.scopeName} budget={budget} extraUsd={extraUsd} copy={copy} money={money} />

          <div>
            <label htmlFor="topup-amount-usd" className="ledger-label">
              {t.amount}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id="topup-amount-usd"
                data-testid="topup-amount-input"
                type="number"
                step="1"
                min="1"
                required
                value={amount}
                onChange={(e) => pickAmount(e.target.value)}
                className="ledger-input w-32 flex-1 font-mono-tabular"
              />
              {AMOUNTS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={amount === preset}
                  title={formatUsdSubtitle(Number(preset), 0) ?? undefined}
                  onClick={() => pickAmount(preset)}
                  className={cn(
                    'min-h-10 rounded-lg border px-2.5 font-mono-tabular text-small font-medium transition-colors sm:min-h-9',
                    amount === preset ? 'border-plot bg-accent-subtle text-plot' : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  +{formatDisplayCurrency(Number(preset), { decimals: 0 })}
                </button>
              ))}
            </div>
          </div>

          <div>
            <label htmlFor="topup-duration-days" className="ledger-label">
              {t.expiresAfter}
            </label>
            <select id="topup-duration-days" value={days} onChange={(e) => setDays(e.target.value)} className="ledger-input">
              {DAYS.map((d) => (
                <option key={d} value={d}>
                  {daysText(Number(d))}
                </option>
              ))}
            </select>
            <p className="ledger-hint">{fill(t.endsNote, { days: daysText(parsedDays) })}</p>
          </div>

          <div>
            <label htmlFor="topup-reason" className="ledger-label">
              {t.reason}
            </label>
            <textarea
              id="topup-reason"
              data-testid="topup-reason-input"
              rows={3}
              required
              minLength={5}
              placeholder={isRequest ? t.reasonRequestHint : t.reasonEmergencyHint}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="ledger-input resize-none"
            />
          </div>
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}

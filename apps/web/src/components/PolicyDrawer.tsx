import { useEffect, useState } from 'react';
import type { ModelCatalogEntry } from '@agy/shared';
import { formatScopeLabel } from '../utils/format';
import { formatCapMoney } from './budgets/budgetsUtils';
import { CapLimitsBar } from './budgets/policy/CapLimitsBar';
import { PolicyCap } from './budgets/policy/PolicyCap';
import { PolicyModels } from './budgets/policy/PolicyModels';
import { PolicyMoreLimits } from './budgets/policy/PolicyMoreLimits';
import { PolicyThresholds } from './budgets/policy/PolicyThresholds';
import { usePolicyForm, type PolicyForm, type PolicyTarget } from './budgets/policy/usePolicyForm';
import { PersonSpendChart, SpendTrendChart } from './budgets/SpendTrendChart';
import { SlideOverDrawer } from './SlideOverDrawer';
import { Chip } from './ui/Chip';
import { Segmented } from './ui/KpiTabs';
import type { Tone } from './ui/tones';
import { formatMoney } from './viz';

export type { PolicyTarget };

type PolicyDrawerTab = 'budget' | 'models';

interface PolicyDrawerProps {
  target: PolicyTarget | null;
  models: ModelCatalogEntry[];
  orgTimezone?: string;
  operatorEmail?: string | null;
  onClose: () => void;
  onSaved: () => void;
}

/** What the cap being edited would mean for new requests. */
function outcomeOf(
  { monthlyUncapped, previewDailyLimit, projectedStatus }: PolicyForm,
  isUser: boolean,
): { tone: Tone; label: string } {
  if (isUser && previewDailyLimit === null && monthlyUncapped) {
    return { tone: 'plain', label: 'No personal cap' };
  }
  if (!isUser && monthlyUncapped) return { tone: 'plain', label: 'Uncapped' };
  if (projectedStatus === 'blocked') return { tone: 'bad', label: 'Hard stop active' };
  if (projectedStatus === 'downgraded') return { tone: 'hot', label: 'Downgrade active' };
  if (projectedStatus === 'alert') return { tone: 'warn', label: 'Near limit' };
  return { tone: 'good', label: 'Within cap' };
}

function CapPicture({ form, target }: { form: PolicyForm; target: PolicyTarget }) {
  const { monthlyUncapped, previewEffectiveLimit, previewPct, previewDailyLimit, previewDailyPct } = form;
  const isUser = target.scopeType === 'user';
  const showDailyLead = isUser && (previewDailyLimit !== null || monthlyUncapped);
  const outcome = outcomeOf(form, isUser);
  const likely = target.trend?.projectedEndUsd;
  const todaySpend = target.dailySpendUsd ?? 0;

  return (
    <section data-testid="policy-cap-picture" aria-label="Current cap status" className="rounded-2xl border border-line bg-paper/60 p-4">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        {showDailyLead ? (
          <div>
            <p>
              <span className="font-mono-tabular text-title font-semibold text-ink">{formatMoney(todaySpend)}</span>
              <span className="ml-1.5 text-small text-muted">
                {previewDailyLimit !== null ? `of ${formatCapMoney(previewDailyLimit)} today` : 'today · no daily cap'}
              </span>
            </p>
            <p className="mt-0.5 text-caption text-muted">
              Spent this month: <span className="font-mono-tabular font-medium text-mid">{formatMoney(target.monthlySpendUsd)}</span>
              {!monthlyUncapped && previewEffectiveLimit > 0 ? (
                <span className="font-mono-tabular"> · Monthly ceiling {formatCapMoney(previewEffectiveLimit)}</span>
              ) : null}
            </p>
          </div>
        ) : (
          <p>
            <span className="font-mono-tabular text-title font-semibold text-ink">{formatMoney(target.monthlySpendUsd)}</span>
            <span className="ml-1.5 text-small text-muted">{monthlyUncapped ? 'this month' : `of ${formatCapMoney(previewEffectiveLimit)}`}</span>
          </p>
        )}
        <Chip tone={outcome.tone}>{outcome.label}</Chip>
      </div>
      {target.activeTopupUsd > 0 && (showDailyLead ? previewDailyLimit !== null : !monthlyUncapped) ? (
        <p className="mt-1 text-caption text-positive">
          Includes +{formatCapMoney(target.activeTopupUsd)}{showDailyLead ? '/day temporary boost' : ' temporary top-up'}
        </p>
      ) : null}
      {showDailyLead ? (
        previewDailyLimit === null ? (
          <div className="hatch-soft mt-4 mb-5 h-9 rounded-xl" />
        ) : previewDailyLimit > 0 ? (
          <CapLimitsBar
            limits={{
              firstAlert: Number(form.alertPct1) || 0,
              secondAlert: Number(form.alertPct2) || 0,
              cheaper: Number(form.downgradePct) || 0,
              stop: Number(form.hardStopPct) || 100,
            }}
            usedPct={previewDailyPct ?? 0}
            usedUsd={todaySpend}
          />
        ) : (
          <div className="mt-4 mb-5 h-9 rounded-xl bg-bad-soft" />
        )
      ) : monthlyUncapped ? (
        <div className="hatch-soft mt-4 mb-5 h-9 rounded-xl" />
      ) : previewEffectiveLimit > 0 ? (
        <CapLimitsBar
          limits={{
            firstAlert: Number(form.alertPct1) || 0,
            secondAlert: Number(form.alertPct2) || 0,
            cheaper: Number(form.downgradePct) || 0,
            stop: Number(form.hardStopPct) || 100,
          }}
          usedPct={previewPct}
          usedUsd={target.monthlySpendUsd}
        />
      ) : (
        <div className="mt-4 mb-5 h-9 rounded-xl bg-bad-soft" />
      )}
      {target.trend ? (
        <SpendTrendChart trend={target.trend} name={target.scopeName} />
      ) : isUser ? (
        <PersonSpendChart userId={target.scopeId} name={target.scopeName} dailyLimitUsd={previewDailyLimit} />
      ) : null}
      {!isUser && likely !== null && likely !== undefined && likely > 0 ? (
        <p className="mt-2 text-small text-mid">
          Projected <b className="font-semibold text-ink">{formatMoney(likely)}</b> by month-end
        </p>
      ) : null}
    </section>
  );
}

/** Changes one cap: the amount, its limits, the models and everything else that belongs to it. */
export function PolicyDrawer({ target, models, orgTimezone = 'UTC', onClose, onSaved }: PolicyDrawerProps) {
  const form = usePolicyForm({ target, models, orgTimezone, onClose, onSaved });
  const { formError, saving, handleSubmit } = form;
  const [tab, setTab] = useState<PolicyDrawerTab>('budget');

  useEffect(() => {
    setTab('budget');
  }, [target?.scopeType, target?.scopeId]);

  const modelsLimitsBadge = form.moreLimitsCount + (form.restrictModels ? 1 : 0);

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={target ? `Edit cap: ${target.scopeName}` : 'Edit cap'}
      subtitle={target ? `${formatScopeLabel(target.scopeType)} · Changes take effect immediately.` : undefined}
      widthClass="max-w-xl"
      testId="policy-drawer"
      footer={
        <>
          <button type="button" id="policy-cancel-btn" onClick={onClose} className="ledger-btn-secondary" disabled={saving}>
            Cancel
          </button>
          <button type="submit" form="policy-editor-form" id="policy-save-btn" data-testid="policy-save-btn" className="ledger-btn-primary" disabled={saving} aria-busy={saving}>
            {saving ? 'Saving…' : 'Save cap'}
          </button>
        </>
      }
    >
      {target ? (
        <form id="policy-editor-form" onSubmit={handleSubmit} className="space-y-5">
          <div className="flex items-center justify-between gap-2">
            <Segmented
              label="Policy editor section"
              testId="policy-drawer-tabs"
              value={tab}
              onChange={setTab}
              options={[
                { id: 'budget', label: 'Budget & thresholds', testId: 'policy-tab-budget' },
                {
                  id: 'models',
                  label: 'Models & limits',
                  count: modelsLimitsBadge > 0 ? modelsLimitsBadge : undefined,
                  testId: 'policy-tab-models',
                },
              ]}
            />
          </div>

          {formError ? (
            <div role="alert" className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked">
              {formError}
            </div>
          ) : null}

          {tab === 'budget' ? (
            <div className="anim-fade space-y-6" data-testid="policy-tab-panel-budget">
              <CapPicture form={form} target={target} />
              <PolicyCap form={form} target={target} />
              <PolicyThresholds form={form} />
            </div>
          ) : (
            <div className="anim-fade space-y-6" data-testid="policy-tab-panel-models">
              <PolicyModels form={form} />
              <PolicyMoreLimits form={form} target={target} defaultOpen />
            </div>
          )}

          <p className="border-t border-line pt-3 text-small text-muted">Totals reset at 00:00 {orgTimezone}. Change this in Settings.</p>
        </form>
      ) : null}
    </SlideOverDrawer>
  );
}

import type { ReactNode } from 'react';
import {
  EVAL_ABSOLUTE_MAX_BUDGET_USD,
  EVAL_DEFAULT_MAX_BUDGET_USD,
  EVAL_HARD_MAX_BUDGET_USD,
} from '@agy/shared';
import { Building2, FlaskConical, HandCoins, Landmark, ShieldCheck, UsersRound, Zap, type LucideIcon } from 'lucide-react';
import { ToggleSwitch } from '../settings/SettingsShared';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { IconTile } from '../ui/Chip';
import type { Tone } from '../ui/tones';
import { formatDisplayCurrency } from '../../utils/format';
import { SaveBar, SettingRow } from './SettingRow';
import { saveSettings, useDraft, useSave, type GuardrailCardProps } from './useGuardrailSettings';

const asText = (n: number | null | undefined) => (n === null || n === undefined ? '' : String(n));
const asNumber = (text: string) => (text.trim() === '' ? null : Number(text));
const usd = (n: number) => formatDisplayCurrency(n, { decimals: Number.isInteger(n) ? 0 : 2 });
const valid = (n: number | null) => n === null || (Number.isFinite(n) && n >= 0);

/** Who decides on a request for more budget, from small amounts to large ones. */
export function ApprovalsCard({ settings, canEdit, onSaved, onStale }: GuardrailCardProps) {
  const { pushToast } = useToast();
  const { saving, run } = useSave(onStale);
  const { draft, dirty, set, discard } = useDraft(
    {
      auto: asText(settings.topupAutoApproveMaxUsd),
      unit: asText(settings.topupBuAdminThresholdUsd),
      org: asText(settings.topupOrgAdminThresholdUsd),
      allowOrgAdminSelfApproval: settings.allowOrgAdminSelfApproval ?? true,
      evalDefault: asText(settings.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD),
      evalHardCap: asText(settings.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD),
    },
    canEdit,
  );
  const auto = asNumber(draft.auto);
  const unit = asNumber(draft.unit);
  const org = asNumber(draft.org);
  const evalDefault = asNumber(draft.evalDefault);
  const evalHardCap = asNumber(draft.evalHardCap);

  function save() {
    if (![auto, unit, org].every(valid)) {
      return pushToast({
        variant: 'error',
        title: 'Invalid approval amounts',
        description: 'Enter non-negative amounts, or leave a field blank to skip that tier.',
      });
    }
    if (
      evalDefault === null ||
      evalHardCap === null ||
      !Number.isFinite(evalDefault) ||
      !Number.isFinite(evalHardCap) ||
      evalDefault <= 0 ||
      evalHardCap <= 0 ||
      evalHardCap > EVAL_ABSOLUTE_MAX_BUDGET_USD ||
      evalDefault > evalHardCap
    ) {
      return pushToast({
        variant: 'error',
        title: 'Invalid evaluation spend caps',
        description: `Default budget must be greater than $0 and no higher than the max cap (up to ${usd(EVAL_ABSOLUTE_MAX_BUDGET_USD)}).`,
      });
    }
    void run(async () => {
      onSaved(
        await saveSettings(settings, {
          topupAutoApproveMaxUsd: auto,
          topupBuAdminThresholdUsd: unit,
          topupOrgAdminThresholdUsd: org,
          allowOrgAdminSelfApproval: draft.allowOrgAdminSelfApproval,
          evalDefaultMaxBudgetUsd: evalDefault,
          evalHardMaxBudgetUsd: evalHardCap,
        }),
      );
      return { title: 'Approval rules saved' };
    }, 'Could not save approval rules');
  }

  const amount = (id: string, name: string, value: string, field: 'auto' | 'unit' | 'org') =>
    canEdit ? (
      <span className="relative block w-[112px]">
        <span aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-small text-muted">
          $
        </span>
        <input
          id={id}
          data-testid={id}
          aria-label={name}
          type="number"
          min="0"
          max="500000"
          step="1"
          placeholder="Off"
          value={value}
          onChange={(e) => set({ [field]: e.target.value })}
          className="ledger-input pl-6 font-mono-tabular"
        />
      </span>
    ) : null;

  // The server treats zero like an empty field.
  const skipped = (n: number | null) => !n || !valid(n);
  return (
    <Card
      span={6}
      wide
      icon={HandCoins}
      title="Budget approvals"
      info="Amounts are in USD. Requests up to the auto-approve threshold are approved automatically; higher requests route to the team manager, business unit admin, or organization admin. Leave a threshold blank to skip that tier."
      testId="ops-topup-approval-policy"
    >
      <ol className="relative">
        <span aria-hidden="true" className="absolute top-5 bottom-5 left-[13px] w-0.5 rounded-full bg-line" />
        <Step icon={Zap} tone="good" off={skipped(auto)} title="Auto-approve" detail={skipped(auto) ? 'Off' : `Up to ${usd(auto!)}`}>
          {amount('ops-topup-auto-approve', 'Auto-approve threshold (USD)', draft.auto, 'auto')}
        </Step>
        <Step
          icon={UsersRound}
          tone="blue"
          title="Team manager"
          detail={skipped(unit) && skipped(org) ? (skipped(auto) ? 'Every request' : 'All higher amounts') : `Up to ${usd(Math.min(skipped(unit) ? Infinity : unit!, skipped(org) ? Infinity : org!))}`}
        />
        <Step icon={Building2} tone="blue" off={skipped(unit)} title="Business unit admin" detail={skipped(unit) ? 'Off' : `Above ${usd(unit!)}${!skipped(org) && org! > unit! ? `, up to ${usd(org!)}` : ''}`}>
          {amount('ops-topup-bu-threshold', 'Business unit admin threshold (USD)', draft.unit, 'unit')}
        </Step>
        <Step icon={Landmark} tone="blue" off={skipped(org)} title="Organization admin" detail={skipped(org) ? 'Off' : `Above ${usd(org!)}`}>
          {amount('ops-topup-org-threshold', 'Organization admin threshold (USD)', draft.org, 'org')}
        </Step>
      </ol>

      <div className="mt-3 border-t border-line pt-2">
        <SettingRow
          icon={ShieldCheck}
          title="Allow org admins to approve own budget requests"
          detail={draft.allowOrgAdminSelfApproval ? 'Allowed (audited)' : '2-admin sign-off'}
          info="Self-approvals are recorded in the audit log. Turn this off to require a second organization admin to approve own requests."
          control={
            canEdit ? (
              <ToggleSwitch
                id="ops-allow-org-admin-self-approval"
                testId="ops-allow-org-admin-self-approval"
                label="Allow org admins to approve own budget requests"
                checked={draft.allowOrgAdminSelfApproval}
                onChange={(allowOrgAdminSelfApproval) => set({ allowOrgAdminSelfApproval })}
              />
            ) : (settings.allowOrgAdminSelfApproval ?? true) ? (
              'On'
            ) : (
              'Off'
            )
          }
        >
          <p className="text-caption text-muted">
            Self-approvals are recorded in the audit log; turning this off enforces two-admin sign-off.
          </p>
        </SettingRow>

        <SettingRow
          icon={FlaskConical}
          title="Model evaluation spend caps"
          detail={`Default ${usd(evalDefault ?? EVAL_DEFAULT_MAX_BUDGET_USD)} · Max cap ${usd(evalHardCap ?? EVAL_HARD_MAX_BUDGET_USD)} per run`}
          info={`Controls the default and hard maximum USD spend limit enforced for coding model evaluation runs (up to ${usd(EVAL_ABSOLUTE_MAX_BUDGET_USD)}).`}
        >
          {canEdit ? (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="block space-y-1">
                <span className="block text-caption font-medium text-mid">
                  Default eval budget (USD)
                </span>
                <span className="relative block">
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-small text-muted"
                  >
                    $
                  </span>
                  <input
                    id="ops-eval-default-budget"
                    data-testid="ops-eval-default-budget"
                    aria-label="Default eval budget (USD)"
                    type="number"
                    min="0.1"
                    max={EVAL_ABSOLUTE_MAX_BUDGET_USD}
                    step="0.5"
                    value={draft.evalDefault}
                    onChange={(e) => set({ evalDefault: e.target.value })}
                    className="ledger-input pl-6 font-mono-tabular"
                  />
                </span>
              </label>
              <label className="block space-y-1">
                <span className="block text-caption font-medium text-mid">
                  Max eval budget cap (USD)
                </span>
                <span className="relative block">
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-small text-muted"
                  >
                    $
                  </span>
                  <input
                    id="ops-eval-hard-cap"
                    data-testid="ops-eval-hard-cap"
                    aria-label="Max eval budget cap (USD)"
                    type="number"
                    min="0.5"
                    max={EVAL_ABSOLUTE_MAX_BUDGET_USD}
                    step="1"
                    value={draft.evalHardCap}
                    onChange={(e) => set({ evalHardCap: e.target.value })}
                    className="ledger-input pl-6 font-mono-tabular"
                  />
                </span>
              </label>
            </div>
          ) : (
            <p className="font-mono-tabular text-small text-mid">
              Default {usd(settings.evalDefaultMaxBudgetUsd ?? EVAL_DEFAULT_MAX_BUDGET_USD)} · Max cap{' '}
              {usd(settings.evalHardMaxBudgetUsd ?? EVAL_HARD_MAX_BUDGET_USD)}
            </p>
          )}
        </SettingRow>
      </div>

      <SaveBar dirty={canEdit && dirty} saving={saving} label="Save approval rules" onSave={save} onDiscard={discard} />
    </Card>
  );
}

function Step({ icon, tone, off, title, detail, children }: { icon: LucideIcon; tone: Tone; off?: boolean; title: string; detail: string; children?: ReactNode }) {
  return (
    <li className="relative flex min-h-[54px] items-center gap-3 py-1.5">
      <span className="rounded-lg bg-card">
        <IconTile icon={icon} tone={off ? 'plain' : tone} size="sm" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-body font-semibold text-ink">{title}</span>
        <span className="block font-mono-tabular text-small text-muted">{detail}</span>
      </span>
      {children}
    </li>
  );
}

import { Building2, FileSpreadsheet, Network, Plus, RefreshCw, TriangleAlert } from 'lucide-react';
import { formatDisplayCurrency } from '../../utils/format';
import { SplitBar } from '../ui/Bars';
import { Callout } from '../ui/Callout';
import { Card } from '../ui/Card';
import { colorFor } from '../ui/colors';
import { TextField } from './parts';
import { isExplicitZeroCap } from './types';
import { NewTeamForm, UnitsAndTeams } from './UnitsAndTeams';
import { readLimits, type BudgetForm, type BudgetStep } from './useBudgetStep';

const LIMIT_COLORS = {
  free: 'var(--heat-2)',
  first: 'color-mix(in srgb, var(--warn-fill) 45%, var(--card))',
  second: 'var(--warn-fill)',
  cheaper: 'var(--hot-fill)',
  stop: 'var(--bad-fill)',
} as const;

const money = (value: number) =>
  formatDisplayCurrency(value, { decimals: Number.isInteger(value) ? 0 : 2 });

export function SetupStepBilling({
  formId,
  budgets,
  adminEmail,
  onSave,
}: {
  formId: string;
  budgets: BudgetStep;
  adminEmail?: string | null;
  onSave: () => void;
}) {
  const { form, change, units, teams, newTeams, errors, testResult } = budgets;
  const orgCap = Number(form.orgCap) || 0;
  const given = units.reduce((sum, u) => sum + (Number(u.monthlyUsdLimit) || 0), 0);
  const over = given - orgCap;
  const teamCount = teams.length + newTeams.length;

  return (
    <form
      id={formId}
      data-testid="onboarding-step-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
      className="space-y-[18px]"
    >
      <Card icon={Building2} title="Organization">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <TextField
            id="onboarding-org-name"
            label="Name"
            required
            minLength={2}
            placeholder="Acme Global Financial"
            value={form.orgName}
            onChange={(orgName) => change({ orgName })}
          />
          <TextField
            id="onboarding-org-limit"
            label="Monthly cap (USD)"
            money
            value={form.orgCap}
            error={errors.org}
            errorTestId="onboarding-org-limit-error"
            warn={isExplicitZeroCap(form.orgCap) ? 'A $0 cap blocks usage immediately.' : null}
            warnTestId="onboarding-org-limit-zero-warn"
            onChange={(value) => {
              change({ orgCap: value });
              budgets.clearError('org');
            }}
          />
          <TextField
            id="onboarding-org-cc"
            label="Cost center (optional)"
            placeholder="CC-AI-PLATFORM"
            mono
            value={form.orgCostCenter}
            onChange={(orgCostCenter) => change({ orgCostCenter })}
          />
        </div>
      </Card>

      <Card
        icon={over > 0 ? TriangleAlert : Network}
        tone={over > 0 ? 'warn' : 'blue'}
        title={`${units.length} ${units.length === 1 ? 'business unit' : 'business units'}, ${teamCount} ${teamCount === 1 ? 'team' : 'teams'}`}
        finding={
          units.length === 0
            ? null
            : over > 0
              ? `Business units total **${money(given)}**, ${money(over)} over the organization cap.`
              : over === 0
                ? `Business units allocate all **${money(orgCap)}**/mo.`
                : `Business units allocate **${money(given)}**/mo; **${money(-over)}** unallocated.`
        }
        info="Every request is checked against the user, team, business unit, and organization limits. You will assign users to these teams in the next steps."
        action={
          units.length > 0 ? (
            <button
              type="button"
              id="btn-onboarding-toggle-add-team"
              data-testid="btn-onboarding-toggle-add-team"
              aria-expanded={budgets.draft.open}
              onClick={() => (budgets.draft.open ? budgets.closeDraft() : budgets.changeDraft({ open: true }))}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <Plus className="size-3.5" strokeWidth={2} aria-hidden="true" />
              Add team
            </button>
          ) : null
        }
      >
        {units.length > 0 ? (
          <SplitBar
            label="Monthly limits by business unit"
            className="mb-4"
            parts={[
              ...units.map((u) => {
                const value = Number(u.monthlyUsdLimit) || 0;
                return { id: u.buId, label: u.name, value, color: colorFor('unit', u.buId), display: money(value) };
              }),
              { id: 'rest', label: 'Unallocated', value: Math.max(0, -over), color: 'var(--viz-0)', display: money(Math.max(0, -over)) },
            ]}
          />
        ) : null}
        <UnitsAndTeams budgets={budgets} />
        {budgets.draft.open ? <NewTeamForm budgets={budgets} managerPlaceholder={adminEmail || 'manager@company.example'} /> : null}
      </Card>

      <LimitsCard form={form} change={change} />

      <Card
        icon={FileSpreadsheet}
        tone="plain"
        title="Billing export (optional)"
        finding="Reconciles gateway usage against your Google Cloud invoice."
        info="The Cloud Billing export table in your analytics warehouse. You can also configure this later in Settings."
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <TextField
            id="onboarding-bq-table"
            label="Cloud Billing export table"
            mono
            placeholder="project.dataset.gcp_billing_export_v1_XXXXXX"
            value={form.billingTable}
            onChange={(billingTable) => {
              change({ billingTable });
              budgets.clearTest();
            }}
            className="flex-1"
          />
          <button
            type="button"
            id="btn-onboarding-test-billing"
            data-testid="btn-onboarding-test-billing"
            disabled={budgets.testing || !form.billingTable.trim()}
            onClick={() => void budgets.testBilling()}
            className="ledger-btn-secondary shrink-0"
          >
            <RefreshCw className={`size-3.5 ${budgets.testing ? 'animate-spin' : ''}`} strokeWidth={1.75} aria-hidden="true" />
            {budgets.testing ? 'Testing…' : 'Test table'}
          </button>
        </div>
        {testResult ? (
          <Callout
            tone={testResult.ok ? 'good' : 'bad'}
            alert={!testResult.ok}
            testId="onboarding-billing-test-result"
            title={testResult.ok ? 'Billing export verified' : 'Unable to read billing table'}
            className="mt-3"
          >
            {testResult.message}
          </Callout>
        ) : null}
      </Card>
    </form>
  );
}

/** Budget alert & enforcement thresholds. The bar reflects the thresholds configured below. */
function LimitsCard({ form, change }: { form: BudgetForm; change: (patch: Partial<BudgetForm>) => void }) {
  const limits = readLimits(form);
  const fields = [
    { key: 'firstAlert', id: 'onboarding-alert-1', label: 'First alert (%)', color: LIMIT_COLORS.first },
    { key: 'secondAlert', id: 'onboarding-alert-2', label: 'Second alert (%)', color: LIMIT_COLORS.second },
    { key: 'cheaper', id: 'onboarding-downgrade-pct', label: 'Fallback model (%)', color: LIMIT_COLORS.cheaper },
    { key: 'stop', id: 'onboarding-hardstop-pct', label: 'Hard stop (%)', color: LIMIT_COLORS.stop },
  ] as const;
  const band = (id: string, label: string, from: number, to: number, color: string) => ({
    id,
    label,
    value: to - from,
    color,
    display: `${from}% to ${to}%`,
  });
  return (
    <Card
      icon={TriangleAlert}
      tone={limits ? 'blue' : 'warn'}
      title="Budget alert & enforcement thresholds"
      finding={
        limits
          ? `Alerts at **${limits.first}%**, fallback models at **${limits.cheaper}%**, hard stop at **${limits.stop}%**.`
          : 'Thresholds must be between 1% and 100% in ascending order.'
      }
      info="Applies to the organization, business units, and teams above. Managers receive threshold alerts. Adjust anytime under Budgets → Policies & thresholds."
    >
      <SplitBar
        label="Budget alert & enforcement thresholds"
        className="mb-4"
        parts={
          limits
            ? [
                band('free', 'Normal usage', 0, limits.first, LIMIT_COLORS.free),
                band('first', 'First alert', limits.first, limits.second, LIMIT_COLORS.first),
                band('second', 'Second alert', limits.second, limits.cheaper, LIMIT_COLORS.second),
                band('cheaper', 'Fallback model', limits.cheaper, limits.stop, LIMIT_COLORS.cheaper),
                band('stop', 'Requests blocked', limits.stop, 100, LIMIT_COLORS.stop),
              ]
            : []
        }
      />
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        {fields.map((f) => (
          <TextField
            key={f.id}
            id={f.id}
            label={f.label}
            mark={f.color}
            type="number"
            min={1}
            max={100}
            mono
            value={form[f.key]}
            onChange={(value) => change({ [f.key]: value })}
          />
        ))}
      </div>
    </Card>
  );
}

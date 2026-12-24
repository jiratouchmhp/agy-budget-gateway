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
            warn={isExplicitZeroCap(form.orgCap) ? 'A $0 cap stops all usage right away.' : null}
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
        title={`${units.length} ${units.length === 1 ? 'unit' : 'units'}, ${teamCount} ${teamCount === 1 ? 'team' : 'teams'}`}
        finding={
          units.length === 0
            ? null
            : over > 0
              ? `Units add up to **${money(given)}**, ${money(over)} over the organization cap.`
              : over === 0
                ? `Units share all of the **${money(orgCap)}** a month.`
                : `Units share **${money(given)}** a month. ${money(-over)} is not given out.`
        }
        info="A request has to fit under every cap above it: the person, the team, the unit and the organization. You will put people into these teams in the next steps."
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
            label="Monthly caps of the units"
            className="mb-4"
            parts={[
              ...units.map((u) => {
                const value = Number(u.monthlyUsdLimit) || 0;
                return { id: u.buId, label: u.name, value, color: colorFor('unit', u.buId), display: money(value) };
              }),
              { id: 'rest', label: 'Not given out', value: Math.max(0, -over), color: 'var(--viz-0)', display: money(Math.max(0, -over)) },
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
        finding="Compares what the gateway counted with your Google Cloud invoice."
        info="The BigQuery table that Google Cloud Billing exports to. You can also add it later in Settings."
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <TextField
            id="onboarding-bq-table"
            label="BigQuery table"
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
            title={testResult.ok ? 'The table can be read' : 'The table could not be read'}
            className="mt-3"
          >
            {testResult.message}
          </Callout>
        ) : null}
      </Card>
    </form>
  );
}

/** What happens as a budget fills up. The bar follows the numbers below it. */
function LimitsCard({ form, change }: { form: BudgetForm; change: (patch: Partial<BudgetForm>) => void }) {
  const limits = readLimits(form);
  const fields = [
    { key: 'firstAlert', id: 'onboarding-alert-1', label: 'First alert (%)', color: LIMIT_COLORS.first },
    { key: 'secondAlert', id: 'onboarding-alert-2', label: 'Second alert (%)', color: LIMIT_COLORS.second },
    { key: 'cheaper', id: 'onboarding-downgrade-pct', label: 'Cheaper models (%)', color: LIMIT_COLORS.cheaper },
    { key: 'stop', id: 'onboarding-hardstop-pct', label: 'Stop (%)', color: LIMIT_COLORS.stop },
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
      title="As a budget fills up"
      finding={
        limits
          ? `Alerts from **${limits.first}%**, cheaper models from **${limits.cheaper}%**, requests stop at **${limits.stop}%**.`
          : 'Each limit has to be the same as or higher than the one before, up to 100%.'
      }
      info="Applies to the organization and to every unit and team above. Managers get the alerts. You can change the limits for one team later."
    >
      <SplitBar
        label="What happens as a budget fills up"
        className="mb-4"
        parts={
          limits
            ? [
                band('free', 'Nothing happens', 0, limits.first, LIMIT_COLORS.free),
                band('first', 'First alert', limits.first, limits.second, LIMIT_COLORS.first),
                band('second', 'Second alert', limits.second, limits.cheaper, LIMIT_COLORS.second),
                band('cheaper', 'Cheaper models', limits.cheaper, limits.stop, LIMIT_COLORS.cheaper),
                band('stop', 'Requests stop', limits.stop, 100, LIMIT_COLORS.stop),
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

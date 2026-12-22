import React from 'react';
import type { OnboardingTestBillingResponse } from '@agy/shared';
import { CheckCircle2, Plus, RefreshCw, Trash2, XCircle } from 'lucide-react';
import {
  isExplicitZeroCap,
  type EditableBuRow,
  type EditableTeamRow,
  type PendingNewTeamRow,
} from './types';

export interface SetupStepBillingProps {
  adminEmail?: string | null;
  orgName: string;
  setOrgName: (val: string) => void;
  orgCostCenter: string;
  setOrgCostCenter: (val: string) => void;
  orgMonthlyUsdLimit: string;
  setOrgMonthlyUsdLimit: (val: string) => void;
  buRows: EditableBuRow[];
  setBuRows: React.Dispatch<React.SetStateAction<EditableBuRow[]>>;
  teamRows: EditableTeamRow[];
  setTeamRows: React.Dispatch<React.SetStateAction<EditableTeamRow[]>>;
  pendingNewTeams: PendingNewTeamRow[];
  onRemovePendingNewTeam: (localId: string) => void;
  showAddTeamForm: boolean;
  setShowAddTeamForm: React.Dispatch<React.SetStateAction<boolean>>;
  newTeamBuId: string;
  setNewTeamBuId: (val: string) => void;
  newTeamName: string;
  setNewTeamName: (val: string) => void;
  newTeamManagerEmail: string;
  setNewTeamManagerEmail: (val: string) => void;
  newTeamLimit: string;
  setNewTeamLimit: (val: string) => void;
  onQueueNewTeam: () => void;
  alertPct1: string;
  setAlertPct1: (val: string) => void;
  alertPct2: string;
  setAlertPct2: (val: string) => void;
  downgradePct: string;
  setDowngradePct: (val: string) => void;
  hardStopPct: string;
  setHardStopPct: (val: string) => void;
  bqBillingExportTable: string;
  setBqBillingExportTable: (val: string) => void;
  testingBilling: boolean;
  billingTestResult: OnboardingTestBillingResponse | null;
  onClearBillingTest: () => void;
  onTestBilling: () => void;
  capFieldErrors: Record<string, string>;
  onClearCapFieldError: (key: string) => void;
  savingStep2: boolean;
  onBack: () => void;
  onSave: (e: React.FormEvent) => void;
}

export function SetupStepBilling({
  adminEmail,
  orgName,
  setOrgName,
  orgCostCenter,
  setOrgCostCenter,
  orgMonthlyUsdLimit,
  setOrgMonthlyUsdLimit,
  buRows,
  setBuRows,
  teamRows,
  setTeamRows,
  pendingNewTeams,
  onRemovePendingNewTeam,
  showAddTeamForm,
  setShowAddTeamForm,
  newTeamBuId,
  setNewTeamBuId,
  newTeamName,
  setNewTeamName,
  newTeamManagerEmail,
  setNewTeamManagerEmail,
  newTeamLimit,
  setNewTeamLimit,
  onQueueNewTeam,
  alertPct1,
  setAlertPct1,
  alertPct2,
  setAlertPct2,
  downgradePct,
  setDowngradePct,
  hardStopPct,
  setHardStopPct,
  bqBillingExportTable,
  setBqBillingExportTable,
  testingBilling,
  billingTestResult,
  onClearBillingTest,
  onTestBilling,
  capFieldErrors,
  onClearCapFieldError,
  savingStep2,
  onBack,
  onSave,
}: SetupStepBillingProps) {
  const allocatedBuTotal = buRows.reduce((sum, b) => sum + (Number(b.monthlyUsdLimit) || 0), 0);
  const orgCapNumber = Number(orgMonthlyUsdLimit) || 0;

  return (
    <form onSubmit={onSave} data-testid="onboarding-step-2" className="space-y-8">
      {/* Organization, business units & teams */}
      <section className="space-y-5 border-t border-line pt-6">
        <div>
          <h3 className="text-lead font-semibold text-ink">
            Organization, business units, and teams
          </h3>
          <p className="mt-0.5 text-small text-muted">
            Add your teams now so you can assign roles and people to them in the next steps.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-x-5 gap-y-4 md:grid-cols-3">
          <div>
            <label htmlFor="onboarding-org-name" className="ledger-label">
              Organization name
            </label>
            <input
              id="onboarding-org-name"
              data-testid="onboarding-org-name"
              type="text"
              required
              minLength={2}
              placeholder="Acme Global Financial"
              value={orgName}
              onChange={(e) => setOrgName(e.target.value)}
              className="ledger-input"
            />
          </div>
          <div>
            <label htmlFor="onboarding-org-cc" className="ledger-label">
              Cost center (optional)
            </label>
            <input
              id="onboarding-org-cc"
              type="text"
              placeholder="CC-AI-PLATFORM"
              value={orgCostCenter}
              onChange={(e) => setOrgCostCenter(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="onboarding-org-limit" className="ledger-label">
              Monthly cap (USD)
            </label>
            <input
              id="onboarding-org-limit"
              data-testid="onboarding-org-limit"
              type="number"
              min="0"
              step="50"
              value={orgMonthlyUsdLimit}
              onChange={(e) => {
                setOrgMonthlyUsdLimit(e.target.value);
                onClearCapFieldError('org');
              }}
              className={`ledger-input font-mono-tabular ${
                capFieldErrors.org ? 'border-status-blocked' : ''
              }`}
            />
            {capFieldErrors.org ? (
              <p
                role="alert"
                data-testid="onboarding-org-limit-error"
                className="mt-1 text-caption font-medium text-status-blocked"
              >
                {capFieldErrors.org}
              </p>
            ) : isExplicitZeroCap(orgMonthlyUsdLimit) ? (
              <p
                data-testid="onboarding-org-limit-zero-warn"
                className="mt-1 text-caption font-medium text-status-alert"
              >
                A $0 cap stops all usage right away.
              </p>
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Business units */}
          <div className="space-y-3">
            <div className="flex items-baseline justify-between gap-2">
              <h4 className="text-body font-semibold text-ink">
                Business units ({buRows.length})
              </h4>
              <span className="font-mono-tabular text-caption text-muted">
                ${allocatedBuTotal.toLocaleString('en-US')} of ${orgCapNumber.toLocaleString('en-US')}
              </span>
            </div>
            <div className="divide-y divide-line border-y border-line">
              {buRows.map((bu) => {
                const errKey = `bu:${bu.buId}`;
                const buErr = capFieldErrors[errKey];
                const buZero = !buErr && isExplicitZeroCap(bu.monthlyUsdLimit);
                return (
                  <div key={bu.buId} className="space-y-1.5 py-3">
                    <div className="grid grid-cols-12 items-center gap-2.5">
                      <div className="col-span-7">
                        <input
                          type="text"
                          aria-label={`Business unit name for ${bu.buId}`}
                          value={bu.name}
                          onChange={(e) =>
                            setBuRows((prev) =>
                              prev.map((item) =>
                                item.buId === bu.buId ? { ...item, name: e.target.value } : item,
                              ),
                            )
                          }
                          className="ledger-input"
                        />
                      </div>
                      <div className="col-span-5">
                        <div className="relative">
                          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono-tabular text-small text-muted">
                            $
                          </span>
                          <input
                            type="number"
                            min="0"
                            step="50"
                            aria-label={`Monthly cap for ${bu.name}`}
                            value={bu.monthlyUsdLimit}
                            onChange={(e) => {
                              const val = e.target.value;
                              setBuRows((prev) =>
                                prev.map((item) =>
                                  item.buId === bu.buId ? { ...item, monthlyUsdLimit: val } : item,
                                ),
                              );
                              onClearCapFieldError(errKey);
                            }}
                            className={`ledger-input pl-6 font-mono-tabular ${
                              buErr ? 'border-status-blocked' : ''
                            }`}
                          />
                        </div>
                      </div>
                    </div>
                    {buErr ? (
                      <p role="alert" className="text-caption font-medium text-status-blocked">
                        {buErr}
                      </p>
                    ) : buZero ? (
                      <p className="text-caption font-medium text-status-alert">
                        A $0 cap stops usage for this unit.
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Teams */}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-body font-semibold text-ink">
                Teams ({teamRows.length + pendingNewTeams.length})
              </h4>
              <button
                type="button"
                id="btn-onboarding-toggle-add-team"
                data-testid="btn-onboarding-toggle-add-team"
                onClick={() => setShowAddTeamForm((v) => !v)}
                className="ledger-btn-secondary px-2.5 py-1 text-caption"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                Add team
              </button>
            </div>

            <div className="divide-y divide-line border-y border-line">
              {teamRows.map((team) => {
                const errKey = `team:${team.teamId}`;
                const teamErr = capFieldErrors[errKey];
                const teamZero = !teamErr && isExplicitZeroCap(team.monthlyUsdLimit);
                return (
                  <div key={team.teamId} className="space-y-1.5 py-3">
                    <div className="grid grid-cols-12 items-start gap-2.5">
                      <div className="col-span-7">
                        <input
                          type="text"
                          aria-label={`Team name for ${team.teamId}`}
                          value={team.name}
                          onChange={(e) =>
                            setTeamRows((prev) =>
                              prev.map((item) =>
                                item.teamId === team.teamId
                                  ? { ...item, name: e.target.value }
                                  : item,
                              ),
                            )
                          }
                          className="ledger-input"
                        />
                        <p className="mt-1 text-caption text-muted">{team.buName}</p>
                      </div>
                      <div className="col-span-5">
                        <div className="relative">
                          <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono-tabular text-small text-muted">
                            $
                          </span>
                          <input
                            type="number"
                            min="0"
                            step="25"
                            aria-label={`Monthly cap for ${team.name}`}
                            value={team.monthlyUsdLimit}
                            onChange={(e) => {
                              const val = e.target.value;
                              setTeamRows((prev) =>
                                prev.map((item) =>
                                  item.teamId === team.teamId
                                    ? { ...item, monthlyUsdLimit: val }
                                    : item,
                                ),
                              );
                              onClearCapFieldError(errKey);
                            }}
                            className={`ledger-input pl-6 font-mono-tabular ${
                              teamErr ? 'border-status-blocked' : ''
                            }`}
                          />
                        </div>
                      </div>
                    </div>
                    {teamErr ? (
                      <p role="alert" className="text-caption font-medium text-status-blocked">
                        {teamErr}
                      </p>
                    ) : teamZero ? (
                      <p className="text-caption font-medium text-status-alert">
                        A $0 cap stops usage for this team.
                      </p>
                    ) : null}
                  </div>
                );
              })}

              {pendingNewTeams.map((nt) => (
                <div
                  key={nt.localId}
                  data-testid="onboarding-pending-new-team"
                  className="flex items-center justify-between gap-3 bg-accent-subtle/60 px-3 py-2.5 text-small"
                >
                  <div className="min-w-0">
                    <p className="font-semibold text-ink">{nt.name}</p>
                    <p className="text-caption text-muted">
                      {nt.buName}
                      {nt.managerEmail ? ` · ${nt.managerEmail}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <span className="font-mono-tabular font-semibold text-ink">
                      ${Number(nt.monthlyUsdLimit).toLocaleString('en-US')}/mo
                    </span>
                    <button
                      type="button"
                      aria-label={`Remove new team ${nt.name}`}
                      onClick={() => onRemovePendingNewTeam(nt.localId)}
                      className="rounded p-1.5 text-muted hover:text-status-blocked"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {showAddTeamForm ? (
              <div
                data-testid="onboarding-add-team-form"
                className="space-y-3 rounded-xl border border-line bg-paper p-4"
              >
                <p className="text-small font-semibold text-ink">Add a team</p>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="onboarding-new-team-bu" className="ledger-label">
                      Business unit
                    </label>
                    <select
                      id="onboarding-new-team-bu"
                      data-testid="onboarding-new-team-bu"
                      value={newTeamBuId || buRows[0]?.buId || ''}
                      onChange={(e) => setNewTeamBuId(e.target.value)}
                      className="ledger-input"
                    >
                      {buRows.map((b) => (
                        <option key={b.buId} value={b.buId}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="onboarding-new-team-name" className="ledger-label">
                      Team name
                    </label>
                    <input
                      id="onboarding-new-team-name"
                      data-testid="onboarding-new-team-name"
                      type="text"
                      placeholder="e.g. Core Platform"
                      value={newTeamName}
                      onChange={(e) => setNewTeamName(e.target.value)}
                      className="ledger-input"
                    />
                  </div>
                  <div>
                    <label htmlFor="onboarding-new-team-limit" className="ledger-label">
                      Monthly cap (USD)
                    </label>
                    <input
                      id="onboarding-new-team-limit"
                      data-testid="onboarding-new-team-limit"
                      type="number"
                      min="0"
                      step="50"
                      value={newTeamLimit}
                      onChange={(e) => {
                        setNewTeamLimit(e.target.value);
                        onClearCapFieldError('newTeamLimit');
                      }}
                      className={`ledger-input font-mono-tabular ${
                        capFieldErrors.newTeamLimit ? 'border-status-blocked' : ''
                      }`}
                    />
                    {capFieldErrors.newTeamLimit ? (
                      <p role="alert" className="mt-1 text-caption font-medium text-status-blocked">
                        {capFieldErrors.newTeamLimit}
                      </p>
                    ) : null}
                  </div>
                  <div>
                    <label htmlFor="onboarding-new-team-manager" className="ledger-label">
                      Manager email (optional)
                    </label>
                    <input
                      id="onboarding-new-team-manager"
                      data-testid="onboarding-new-team-manager"
                      type="email"
                      placeholder={adminEmail || 'manager@company.example'}
                      value={newTeamManagerEmail}
                      onChange={(e) => setNewTeamManagerEmail(e.target.value)}
                      className="ledger-input"
                    />
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setShowAddTeamForm(false);
                      setNewTeamName('');
                      setNewTeamManagerEmail('');
                    }}
                    className="ledger-btn-secondary"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    id="btn-onboarding-queue-team"
                    data-testid="btn-onboarding-queue-team"
                    onClick={onQueueNewTeam}
                    className="ledger-btn-secondary"
                  >
                    Add to list
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </section>

      {/* Progressive budget thresholds */}
      <section className="space-y-4 border-t border-line pt-6">
        <div>
          <h3 className="text-lead font-semibold text-ink">Default cap thresholds</h3>
          <p className="mt-0.5 text-small text-muted">
            When spend crosses each mark, the gateway notifies managers, moves requests to a
            cheaper model, or stops at the cap.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <div>
            <label htmlFor="onboarding-alert-1" className="ledger-label">
              First alert (%)
            </label>
            <input
              id="onboarding-alert-1"
              type="number"
              min="1"
              max="100"
              value={alertPct1}
              onChange={(e) => setAlertPct1(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="onboarding-alert-2" className="ledger-label">
              Second alert (%)
            </label>
            <input
              id="onboarding-alert-2"
              type="number"
              min="1"
              max="100"
              value={alertPct2}
              onChange={(e) => setAlertPct2(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="onboarding-downgrade-pct" className="ledger-label">
              Move to cheaper model (%)
            </label>
            <input
              id="onboarding-downgrade-pct"
              type="number"
              min="1"
              max="100"
              value={downgradePct}
              onChange={(e) => setDowngradePct(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="onboarding-hardstop-pct" className="ledger-label">
              Stop at cap (%)
            </label>
            <input
              id="onboarding-hardstop-pct"
              type="number"
              min="1"
              max="100"
              value={hardStopPct}
              onChange={(e) => setHardStopPct(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>
      </section>

      {/* Optional BigQuery Cloud Billing export */}
      <section className="space-y-3 border-t border-line pt-6">
        <div>
          <h3 className="text-lead font-semibold text-ink">
            BigQuery billing export (optional)
          </h3>
          <p className="mt-0.5 text-small text-muted">
            Connect your Google Cloud billing export table to compare gateway spend with invoice
            totals. You can skip this and add it later in Settings.
          </p>
        </div>

        <div>
          <label htmlFor="onboarding-bq-table" className="ledger-label">
            BigQuery table name
          </label>
          <div className="flex flex-col gap-2.5 sm:flex-row">
            <input
              id="onboarding-bq-table"
              data-testid="onboarding-bq-table"
              type="text"
              placeholder="project.dataset.gcp_billing_export_v1_XXXXXX"
              value={bqBillingExportTable}
              onChange={(e) => {
                setBqBillingExportTable(e.target.value);
                onClearBillingTest();
              }}
              className="ledger-input flex-1 font-mono-tabular"
            />
            <button
              type="button"
              id="btn-onboarding-test-billing"
              data-testid="btn-onboarding-test-billing"
              disabled={testingBilling || !bqBillingExportTable.trim()}
              onClick={onTestBilling}
              className="ledger-btn-secondary shrink-0"
            >
              <RefreshCw
                className={`size-3.5 ${testingBilling ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {testingBilling ? 'Checking table…' : 'Test table'}
            </button>
          </div>
        </div>

        {billingTestResult ? (
          <div
            data-testid="onboarding-billing-test-result"
            className={`flex items-start gap-2.5 rounded-lg border px-4 py-3 text-small ${
              billingTestResult.ok
                ? 'border-status-healthy-border bg-positive-soft text-positive'
                : 'border-status-blocked-border bg-status-blocked-bg text-status-blocked'
            }`}
          >
            {billingTestResult.ok ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            ) : (
              <XCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            )}
            <div className="min-w-0 space-y-0.5">
              <p className="font-semibold">
                {billingTestResult.ok ? 'BigQuery table reachable' : 'Could not read BigQuery table'}
              </p>
              <p className="text-ink">{billingTestResult.message}</p>
            </div>
          </div>
        ) : null}
      </section>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-5">
        <button type="button" onClick={onBack} className="ledger-btn-secondary">
          Back to sign-in
        </button>
        <button
          type="submit"
          id="btn-onboarding-save-step2"
          data-testid="btn-onboarding-save-step2"
          disabled={savingStep2}
          className="ledger-btn-primary px-5 py-2.5 text-body"
        >
          {savingStep2 ? 'Saving…' : 'Save and continue'}
        </button>
      </div>
    </form>
  );
}

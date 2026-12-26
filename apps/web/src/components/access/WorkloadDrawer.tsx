import { useEffect, useMemo, useState } from 'react';
import type { ServiceAccount } from '@agy/shared';
import { createServiceAccount, updateServiceAccount } from '../../api/client';
import { useSession } from '../../session';
import { formatDisplayCurrency } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { SearchableSelect } from '../ui/SearchableSelect';

const WIF_ISSUER_PRESETS = [
  {
    id: 'github',
    label: 'GitHub Actions',
    issuer: 'https://token.actions.githubusercontent.com',
    subjectHint: 'repo:org/repo:ref:refs/heads/main',
  },
  {
    id: 'gcp',
    label: 'Google Cloud',
    issuer: 'https://accounts.google.com',
    subjectHint: '105312345678901234567',
  },
  {
    id: 'gitlab',
    label: 'GitLab CI',
    issuer: 'https://gitlab.com',
    subjectHint: 'project_path:org/repo:ref_type:branch:ref:main',
  },
] as const;

/** Every active team with the unit it belongs to. */
export function useTeamOptions() {
  const { tree } = useSession();
  return useMemo(() => {
    const list: Array<{
      orgId: string;
      buId: string;
      buName: string;
      teamId: string;
      teamName: string;
    }> = [];
    for (const org of tree?.organizations ?? []) {
      for (const bu of org.businessUnits) {
        for (const tm of bu.teams) {
          if (!tm.active) continue;
          list.push({
            orgId: org.orgId,
            buId: bu.buId,
            buName: bu.name,
            teamId: tm.teamId,
            teamName: tm.name,
          });
        }
      }
    }
    return list;
  }, [tree]);
}

/** The form behind "Add workload" and "Edit workload". */
export function WorkloadDrawer({
  open,
  editing = null,
  onClose,
  onCreated,
}: {
  open: boolean;
  editing?: ServiceAccount | null;
  onClose: () => void;
  onCreated: () => void;
}) {
  const { pushToast } = useToast();
  const teamOptions = useTeamOptions();
  const isEditing = Boolean(editing);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedTeamId, setSelectedTeamId] = useState('');
  const [wifIssuer, setWifIssuer] = useState<string>(WIF_ISSUER_PRESETS[0].issuer);
  const [wifSubjectPattern, setWifSubjectPattern] = useState('');
  const [allowedCidrsRaw, setAllowedCidrsRaw] = useState('');
  const [monthlyUsdLimit, setMonthlyUsdLimit] = useState('100');
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setName(editing.name);
      setDescription(editing.description ?? '');
      setSelectedTeamId(editing.teamId);
      setWifIssuer(editing.wifIssuer);
      setWifSubjectPattern(editing.wifSubjectPattern);
      setAllowedCidrsRaw(editing.allowedCidrs.join(', '));
      setMonthlyUsdLimit(String(editing.monthlyUsdLimit));
    } else {
      setName('');
      setDescription('');
      setSelectedTeamId(teamOptions[0]?.teamId ?? '');
      setWifIssuer(WIF_ISSUER_PRESETS[0].issuer);
      setWifSubjectPattern('');
      setAllowedCidrsRaw('');
      setMonthlyUsdLimit('100');
    }
    setFormError(null);
  }, [open, editing, teamOptions]);

  async function handleCreateSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setFormError('Enter a workload name with at least 2 characters.');
      return;
    }
    const targetTeam = teamOptions.find((t) => t.teamId === selectedTeamId);
    if (!targetTeam) {
      setFormError('Select the team that owns this workload.');
      return;
    }
    const parsedLimit = Number(monthlyUsdLimit);
    if (!Number.isFinite(parsedLimit) || parsedLimit < 0) {
      setFormError('Monthly budget cap must be zero or greater.');
      return;
    }
    const cidrs = allowedCidrsRaw
      .split(/[,\n\s]+/)
      .map((c) => c.trim())
      .filter(Boolean);

    setCreating(true);
    try {
      if (editing) {
        await updateServiceAccount(editing.saId, {
          name: trimmedName,
          description: description.trim() || null,
          buId: targetTeam.buId,
          teamId: targetTeam.teamId,
          wifIssuer: wifIssuer.trim(),
          wifSubjectPattern: wifSubjectPattern.trim(),
          allowedCidrs: cidrs,
          monthlyUsdLimit: parsedLimit,
        });
        onClose();
        pushToast({
          variant: 'success',
          title: `Saved workload "${trimmedName}"`,
          description: `Assigned to ${targetTeam.teamName} with a ${formatDisplayCurrency(parsedLimit)} monthly cap.`,
        });
      } else {
        await createServiceAccount({
          name: trimmedName,
          description: description.trim() || null,
          orgId: targetTeam.orgId,
          buId: targetTeam.buId,
          teamId: targetTeam.teamId,
          wifIssuer: wifIssuer.trim(),
          wifSubjectPattern: wifSubjectPattern.trim(),
          allowedCidrs: cidrs,
          monthlyUsdLimit: parsedLimit,
        });
        onClose();
        pushToast({
          variant: 'success',
          title: `Added workload "${trimmedName}"`,
          description: `Assigned to ${targetTeam.teamName} with a ${formatDisplayCurrency(parsedLimit)} monthly cap.`,
        });
      }
      onCreated();
    } catch (err) {
      setFormError(
        err instanceof Error
          ? err.message
          : isEditing
            ? 'Unable to update workload.'
            : 'Unable to add workload.',
      );
    } finally {
      setCreating(false);
    }
  }

  const activePreset = WIF_ISSUER_PRESETS.find((p) => p.issuer === wifIssuer.trim());
  const teamSelectOptions = useMemo(
    () =>
      teamOptions.map((tm) => ({
        value: tm.teamId,
        label: `${tm.buName} / ${tm.teamName}`,
        searchText: `${tm.buName} ${tm.teamName} ${tm.teamId}`,
      })),
    [teamOptions],
  );

  return (
    <SlideOverDrawer
      open={open}
      onClose={() => !creating && onClose()}
      title={isEditing ? 'Edit workload' : 'Add workload'}
      subtitle="Authenticates via workload identity federation without static keys."
      testId="create-workload-identity-drawer"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            disabled={creating}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="create-workload-identity-form"
            data-testid="btn-submit-workload-identity"
            disabled={creating}
            className="ledger-btn-primary"
          >
            {creating ? (isEditing ? 'Saving…' : 'Adding…') : isEditing ? 'Save changes' : 'Add workload'}
          </button>
        </>
      }
    >
      <form
        id="create-workload-identity-form"
        onSubmit={handleCreateSubmit}
        className="space-y-4"
      >
        {formError ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
          >
            {formError}
          </div>
        ) : null}

        <div>
          <label htmlFor="wi-name" className="ledger-label">
            Workload name
          </label>
          <input
            id="wi-name"
            data-testid="wi-name"
            type="text"
            required
            minLength={2}
            maxLength={120}
            placeholder="e.g. github-pr-reviewer"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="ledger-input"
          />
        </div>

        <div>
          <label htmlFor="wi-description" className="ledger-label">
            Description (optional)
          </label>
          <input
            id="wi-description"
            type="text"
            maxLength={500}
            placeholder="Automated code review bot for payments repository"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="ledger-input"
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="wi-team" className="ledger-label">
              Owning team
            </label>
            <SearchableSelect
              id="wi-team"
              testId="wi-team"
              ariaLabel="Owning team"
              value={selectedTeamId}
              onChange={setSelectedTeamId}
              options={teamSelectOptions}
              placeholder="Select team…"
              searchPlaceholder="Search teams…"
            />
          </div>

          <div>
            <label htmlFor="wi-monthly-limit" className="ledger-label">
              Monthly budget cap (USD)
            </label>
            <input
              id="wi-monthly-limit"
              data-testid="wi-monthly-limit"
              type="number"
              min="0"
              step="1"
              required
              value={monthlyUsdLimit}
              onChange={(e) => setMonthlyUsdLimit(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="space-y-3 border-t border-line pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="wi-issuer" className="ledger-label mb-0">
              OIDC issuer URL
            </label>
            <div className="flex flex-wrap gap-1.5">
              {WIF_ISSUER_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  data-testid={`wi-preset-${preset.id}`}
                  onClick={() => setWifIssuer(preset.issuer)}
                  className={`min-h-10 rounded-lg border px-2.5 py-1 text-caption sm:min-h-7 font-medium transition-colors ${
                    wifIssuer.trim() === preset.issuer
                      ? 'border-plot bg-accent-subtle text-plot'
                      : 'border-line bg-card text-mid hover:border-plot hover:text-plot'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
          <input
            id="wi-issuer"
            data-testid="wi-issuer"
            type="url"
            required
            placeholder="https://token.actions.githubusercontent.com"
            value={wifIssuer}
            onChange={(e) => setWifIssuer(e.target.value)}
            className="ledger-input font-code"
          />

          <div>
            <label htmlFor="wi-subject-pattern" className="ledger-label">
              Subject pattern
            </label>
            <input
              id="wi-subject-pattern"
              data-testid="wi-subject-pattern"
              type="text"
              required
              maxLength={512}
              placeholder={activePreset?.subjectHint ?? 'repo:org/repo:ref:refs/heads/main'}
              value={wifSubjectPattern}
              onChange={(e) => setWifSubjectPattern(e.target.value)}
              className="ledger-input font-code"
            />
            <p className="ledger-hint">
              Exact subject claim or wildcard (*) pattern matched on authentication.
            </p>
          </div>
        </div>

        <div>
          <label htmlFor="wi-allowed-cidrs" className="ledger-label">
            Allowed IP ranges (optional)
          </label>
          <input
            id="wi-allowed-cidrs"
            data-testid="wi-allowed-cidrs"
            type="text"
            placeholder="e.g. 34.120.0.0/16, 140.82.112.0/20"
            value={allowedCidrsRaw}
            onChange={(e) => setAllowedCidrsRaw(e.target.value)}
            className="ledger-input font-code"
          />
          <p className="ledger-hint">
            Comma-separated CIDR blocks. Leave blank to allow any source IP.
          </p>
        </div>
      </form>
    </SlideOverDrawer>
  );
}

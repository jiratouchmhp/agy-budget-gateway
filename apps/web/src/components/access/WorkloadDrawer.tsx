import { useEffect, useMemo, useState } from 'react';
import type { ModelCatalogEntry, ServiceAccount } from '@agy/shared';
import { Check, Search } from 'lucide-react';
import { createServiceAccount, getModels, updateServiceAccount } from '../../api/client';
import { useSession } from '../../session';
import { cn } from '../../utils/cn';
import { formatDisplayCurrency } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Chip } from '../ui/Chip';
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
  onCreated: (saved: ServiceAccount, isNew: boolean) => void;
}) {
  const { pushToast } = useToast();
  const teamOptions = useTeamOptions();
  const isEditing = Boolean(editing);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedTeamId, setSelectedTeamId] = useState('');
  const [wifIssuer, setWifIssuer] = useState<string>(WIF_ISSUER_PRESETS[0].issuer);
  const [wifSubjectPattern, setWifSubjectPattern] = useState('');
  const [wifAudience, setWifAudience] = useState('');
  const [allowedCidrsRaw, setAllowedCidrsRaw] = useState('');
  const [monthlyUsdLimit, setMonthlyUsdLimit] = useState('100');

  const [restrictModels, setRestrictModels] = useState(false);
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>([]);
  const [modelSearch, setModelSearch] = useState('');
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);

  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoadingModels(true);
    getModels()
      .then((list) => {
        if (!active) return;
        setModels(list.filter((m) => m.lifecycleStatus !== 'draft' && m.enabled !== false));
      })
      .catch(() => {
        if (active) setModels([]);
      })
      .finally(() => {
        if (active) setLoadingModels(false);
      });
    return () => {
      active = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setName(editing.name);
      setDescription(editing.description ?? '');
      setSelectedTeamId(editing.teamId);
      setWifIssuer(editing.wifIssuer);
      setWifSubjectPattern(editing.wifSubjectPattern);
      setWifAudience(editing.wifAudience ?? '');
      setAllowedCidrsRaw(editing.allowedCidrs.join(', '));
      setMonthlyUsdLimit(String(editing.monthlyUsdLimit));
      const initialModels = editing.allowedModelIds ?? [];
      setRestrictModels(initialModels.length > 0);
      setSelectedModelIds(initialModels);
    } else {
      setName('');
      setDescription('');
      setSelectedTeamId(teamOptions[0]?.teamId ?? '');
      setWifIssuer(WIF_ISSUER_PRESETS[0].issuer);
      setWifSubjectPattern('');
      setWifAudience('');
      setAllowedCidrsRaw('');
      setMonthlyUsdLimit('100');
      setRestrictModels(false);
      setSelectedModelIds([]);
    }
    setModelSearch('');
    setFormError(null);
  }, [open, editing, teamOptions]);

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return models;
    return models.filter((m) =>
      `${m.displayName} ${m.modelId} ${m.provider}`.toLowerCase().includes(q),
    );
  }, [models, modelSearch]);

  function toggleModel(modelId: string) {
    setSelectedModelIds((prev) =>
      prev.includes(modelId) ? prev.filter((id) => id !== modelId) : [...prev, modelId],
    );
  }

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
    if (restrictModels && selectedModelIds.length === 0) {
      setFormError('Select at least one allowed model, or switch to allow all enabled models.');
      return;
    }
    const cidrs = allowedCidrsRaw
      .split(/[,\n\s]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    const audienceValue = wifAudience.trim() || null;
    const allowedModelIds = restrictModels ? selectedModelIds : null;

    setCreating(true);
    try {
      if (editing) {
        const saved = await updateServiceAccount(editing.saId, {
          name: trimmedName,
          description: description.trim() || null,
          buId: targetTeam.buId,
          teamId: targetTeam.teamId,
          wifIssuer: wifIssuer.trim(),
          wifSubjectPattern: wifSubjectPattern.trim(),
          wifAudience: audienceValue,
          allowedCidrs: cidrs,
          allowedModelIds,
          monthlyUsdLimit: parsedLimit,
        });
        onClose();
        pushToast({
          variant: 'success',
          title: `Saved workload "${trimmedName}"`,
          description: `Assigned to ${targetTeam.teamName} with a ${formatDisplayCurrency(parsedLimit)} monthly cap.`,
        });
        onCreated(saved, false);
      } else {
        const saved = await createServiceAccount({
          name: trimmedName,
          description: description.trim() || null,
          orgId: targetTeam.orgId,
          buId: targetTeam.buId,
          teamId: targetTeam.teamId,
          wifIssuer: wifIssuer.trim(),
          wifSubjectPattern: wifSubjectPattern.trim(),
          wifAudience: audienceValue,
          allowedCidrs: cidrs,
          allowedModelIds,
          monthlyUsdLimit: parsedLimit,
        });
        onClose();
        pushToast({
          variant: 'success',
          title: `Added workload "${trimmedName}"`,
          description: `Assigned to ${targetTeam.teamName} with a ${formatDisplayCurrency(parsedLimit)} monthly cap.`,
        });
        onCreated(saved, true);
      }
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
  const defaultAudienceHint =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://console.example.com';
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
                  className={cn(
                    'min-h-10 rounded-lg border px-2.5 py-1 text-caption font-medium transition-colors sm:min-h-7',
                    wifIssuer.trim() === preset.issuer
                      ? 'border-plot bg-accent-subtle text-plot'
                      : 'border-line bg-card text-mid hover:border-plot hover:text-plot',
                  )}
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

          <div>
            <label htmlFor="wi-audience" className="ledger-label">
              Expected OIDC audience (optional)
            </label>
            <input
              id="wi-audience"
              data-testid="wi-audience"
              type="text"
              maxLength={256}
              placeholder={defaultAudienceHint}
              value={wifAudience}
              onChange={(e) => setWifAudience(e.target.value)}
              className="ledger-input font-code"
            />
            <p className="ledger-hint">
              Leave blank to validate tokens against this console URL.
            </p>
          </div>
        </div>

        <div className="space-y-2.5 border-t border-line pt-4" data-testid="wi-allowed-models-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="ledger-label mb-0">Allowed models</span>
            <div className="inline-flex rounded-lg border border-line bg-paper p-0.5 text-caption">
              <button
                type="button"
                data-testid="wi-models-mode-all"
                onClick={() => setRestrictModels(false)}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  !restrictModels ? 'bg-card text-ink shadow-ledger' : 'text-mid hover:text-ink',
                )}
              >
                All enabled
              </button>
              <button
                type="button"
                data-testid="wi-models-mode-restrict"
                onClick={() => setRestrictModels(true)}
                className={cn(
                  'rounded-md px-2.5 py-1 font-medium transition-colors',
                  restrictModels ? 'bg-card text-ink shadow-ledger' : 'text-mid hover:text-ink',
                )}
              >
                Restrict ({selectedModelIds.length})
              </button>
            </div>
          </div>

          {!restrictModels ? (
            <p className="text-caption text-mid">
              This workload can call any enabled, non-draft model permitted for its team.
            </p>
          ) : (
            <div className="space-y-2 rounded-xl border border-line bg-paper p-3">
              {models.length > 6 ? (
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    aria-label="Filter models"
                    placeholder="Filter enabled models…"
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    className="preline-search-soft h-8 w-full pl-8 pr-3 text-small"
                  />
                </div>
              ) : null}

              {loadingModels ? (
                <p className="py-2 text-caption text-muted">Loading enabled models…</p>
              ) : filteredModels.length === 0 ? (
                <p className="py-2 text-caption text-muted">No matching enabled models found.</p>
              ) : (
                <ul className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
                  {filteredModels.map((m) => {
                    const checked = selectedModelIds.includes(m.modelId);
                    return (
                      <li key={m.modelId}>
                        <label
                          className={cn(
                            'flex cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-small transition-colors',
                            checked
                              ? 'border-plot/50 bg-accent-subtle/50 text-ink'
                              : 'border-transparent bg-card text-ink hover:bg-well',
                          )}
                        >
                          <input
                            type="checkbox"
                            data-testid={`wi-model-checkbox-${m.modelId}`}
                            checked={checked}
                            onChange={() => toggleModel(m.modelId)}
                            className="sr-only"
                          />
                          <span
                            aria-hidden="true"
                            className={cn(
                              'grid size-4 shrink-0 place-items-center rounded border',
                              checked
                                ? 'border-plot bg-plot text-white'
                                : 'border-line-strong bg-card',
                            )}
                          >
                            {checked ? <Check className="size-3" strokeWidth={2.5} /> : null}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-medium">
                            {m.displayName}
                          </span>
                          <span className="shrink-0 font-code text-caption text-muted">
                            {m.modelId}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}

              {selectedModelIds.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-line pt-2">
                  {selectedModelIds.map((id) => (
                    <Chip key={id} tone="blue" className="font-code">
                      {id}
                    </Chip>
                  ))}
                </div>
              ) : null}
            </div>
          )}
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

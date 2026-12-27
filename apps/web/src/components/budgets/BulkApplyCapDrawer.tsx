import { useContext, useEffect, useMemo, useState } from 'react';
import type { BulkApplyDailyCapMode, BusinessUnitNode } from '@agy/shared';
import { bulkApplyCap, type BulkApplyCapResponse } from '../../api/client';
import { SessionContext } from '../../session';
import { cn } from '../../utils/cn';
import { formatDisplayCurrency, pluralize } from '../../utils/format';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { Face } from '../ui/Face';
import { SearchableSelect } from '../ui/SearchableSelect';
import type { DirectoryPerson, FlatTeam } from './budgetsUtils';

export interface BulkApplyCapDrawerProps {
  open: boolean;
  onClose: () => void;
  onApplied: () => void;
  isOrgAdmin?: boolean;
  isTeamManager: boolean;
  userTeamId: string | null;
  manageableUnits: readonly BusinessUnitNode[];
  manageableTeams: readonly FlatTeam[];
  defaultUnitId?: string;
  defaultTeamId?: string;
  selectedUsers?: readonly DirectoryPerson[];
  initialResetToInherited?: boolean;
}

type BulkTargetType = 'org_wide' | 'selected_users' | 'users_in_team' | 'users_in_bu';

export function BulkApplyCapDrawer({
  open,
  onClose,
  onApplied,
  isOrgAdmin: isOrgAdminProp,
  isTeamManager,
  userTeamId,
  manageableUnits,
  manageableTeams,
  defaultUnitId,
  defaultTeamId,
  selectedUsers = [],
  initialResetToInherited = false,
}: BulkApplyCapDrawerProps) {
  const { pushToast } = useToast();
  const session = useContext(SessionContext);
  const isOrgAdmin = isOrgAdminProp ?? session?.role === 'org_admin';

  const [targetType, setTargetType] = useState<BulkTargetType>('users_in_team');
  const [parentId, setParentId] = useState('');
  const [resetToInherited, setResetToInherited] = useState(false);
  const [monthlyUsd, setMonthlyUsd] = useState('');
  const [monthlyUncapped, setMonthlyUncapped] = useState(true);
  const [dailyCapMode, setDailyCapMode] = useState<BulkApplyDailyCapMode>('set');
  const [dailyUsd, setDailyUsd] = useState('25');
  const [preview, setPreview] = useState<BulkApplyCapResponse | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setPreview(null);
    setResetToInherited(initialResetToInherited);
    setDailyCapMode('set');
    setMonthlyUncapped(true);
    setMonthlyUsd('');
    setDailyUsd('25');

    if (selectedUsers.length > 0) {
      setTargetType('selected_users');
      setParentId('');
    } else if (isTeamManager && userTeamId) {
      setTargetType('users_in_team');
      setParentId(userTeamId);
    } else if (defaultTeamId && manageableTeams.some((t) => t.teamId === defaultTeamId)) {
      setTargetType('users_in_team');
      setParentId(defaultTeamId);
    } else if (defaultUnitId && manageableUnits.some((u) => u.buId === defaultUnitId)) {
      setTargetType('users_in_bu');
      setParentId(defaultUnitId);
    } else if (isOrgAdmin) {
      setTargetType('org_wide');
      setParentId('');
    } else if (manageableTeams[0]) {
      setTargetType('users_in_team');
      setParentId(manageableTeams[0].teamId);
    } else if (manageableUnits[0]) {
      setTargetType('users_in_bu');
      setParentId(manageableUnits[0].buId);
    } else {
      setTargetType('users_in_team');
      setParentId('');
    }
  }, [open, selectedUsers.length, initialResetToInherited, isOrgAdmin, isTeamManager, userTeamId, defaultTeamId, defaultUnitId, manageableTeams, manageableUnits]);

  const targetLabel = useMemo(() => {
    if (targetType === 'org_wide') {
      return 'all active users across the company';
    }
    if (targetType === 'selected_users') {
      return pluralize(selectedUsers.length, 'selected person', 'selected people');
    }
    if (!parentId) return 'Not chosen';
    if (targetType === 'users_in_team') {
      const tm = manageableTeams.find((t) => t.teamId === parentId);
      return tm ? `${tm.name} (${tm.buName})` : parentId;
    }
    const unit = manageableUnits.find((u) => u.buId === parentId);
    return unit ? unit.name : parentId;
  }, [targetType, selectedUsers.length, parentId, manageableTeams, manageableUnits]);

  function validateInput(): { monthlyNum: number; dailyNum: number | null | undefined } | null {
    if (targetType === 'selected_users') {
      if (selectedUsers.length === 0) {
        setError('Select at least one person from the list.');
        return null;
      }
    } else if (targetType !== 'org_wide' && !parentId) {
      setError('Choose a team or business unit first.');
      return null;
    }

    if (resetToInherited) {
      return { monthlyNum: 0, dailyNum: undefined };
    }

    const monthlyNum = monthlyUncapped ? 0 : Number(monthlyUsd);
    if (!monthlyUncapped && (!Number.isFinite(monthlyNum) || monthlyNum < 0)) {
      setError('Monthly cap must be $0 or higher.');
      return null;
    }

    let dailyNum: number | null | undefined = undefined;
    if (dailyCapMode === 'set') {
      const parsedDaily = Number(dailyUsd);
      if (dailyUsd.trim() === '' || !Number.isFinite(parsedDaily) || parsedDaily < 0) {
        setError('Enter a valid daily cap ($0 or higher).');
        return null;
      }
      dailyNum = parsedDaily;
    } else if (dailyCapMode === 'remove') {
      dailyNum = null;
    }

    return { monthlyNum, dailyNum };
  }

  function buildScopePayload() {
    if (targetType === 'org_wide') {
      return { orgWide: true as const };
    }
    if (targetType === 'selected_users') {
      return { userIds: selectedUsers.map((u) => u.userId) };
    }
    if (targetType === 'users_in_team') {
      return { teamId: parentId };
    }
    return { buId: parentId };
  }

  function buildPayload(validated: { monthlyNum: number; dailyNum: number | null | undefined }, dryRun: boolean) {
    if (resetToInherited) {
      return {
        ...buildScopePayload(),
        resetToInherited: true,
        dryRun,
      };
    }
    return {
      ...buildScopePayload(),
      monthlyUsdLimit: validated.monthlyNum,
      monthlyUncapped,
      dailyCapMode,
      ...(dailyCapMode === 'set' ? { dailyUsdLimit: validated.dailyNum } : {}),
      dryRun,
    };
  }

  async function handlePreviewImpact() {
    const validated = validateInput();
    if (!validated) return;
    setPreviewing(true);
    setError(null);
    try {
      const res = await bulkApplyCap(buildPayload(validated, true));
      setPreview(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not calculate preview. Try again.');
    } finally {
      setPreviewing(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!preview) {
      await handlePreviewImpact();
      return;
    }
    const validated = validateInput();
    if (!validated) return;

    setSaving(true);
    setError(null);
    try {
      const res = await bulkApplyCap(buildPayload(validated, false));
      pushToast({
        variant: 'success',
        title: resetToInherited
          ? `Reset ${pluralize(res.updatedCount, 'person', 'people')} to inherited defaults`
          : `Updated allowances for ${pluralize(res.updatedCount, 'person', 'people')}`,
        description: resetToInherited
          ? `Synced ${targetLabel} back to their company, unit, or team daily defaults.`
          : dailyCapMode === 'set' && validated.dailyNum !== null && validated.dailyNum !== undefined
            ? `Set daily allowance to ${formatDisplayCurrency(validated.dailyNum, { decimals: 0 })}/day across ${targetLabel}.`
            : dailyCapMode === 'remove'
              ? `Removed daily caps across ${targetLabel}.`
              : monthlyUncapped
                ? `Removed optional monthly personal ceilings across ${targetLabel}.`
                : `Set monthly personal ceiling to ${formatDisplayCurrency(validated.monthlyNum, { decimals: 0 })} across ${targetLabel}.`,
      });
      onApplied();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update caps. Try again.');
    } finally {
      setSaving(false);
    }
  }

  const affectedCount = preview?.affectedCount ?? preview?.affectedUserCount ?? 0;

  return (
    <SlideOverDrawer
      open={open}
      onClose={onClose}
      title="Bulk edit user caps"
      subtitle="Update or reset daily allowances across multiple users. Preview affected accounts before applying."
      testId="bulk-apply-drawer"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="ledger-btn-secondary"
            disabled={saving || previewing}
          >
            Cancel
          </button>
          {preview ? (
            <>
              <button
                type="button"
                id="btn-bulk-repreview"
                onClick={() => void handlePreviewImpact()}
                className="ledger-btn-secondary"
                disabled={saving || previewing}
              >
                {previewing ? 'Refreshing…' : 'Refresh preview'}
              </button>
              <button
                type="submit"
                form="bulk-apply-form"
                id="btn-bulk-confirm-apply"
                data-testid="btn-bulk-confirm-apply"
                className="ledger-btn-primary"
                disabled={saving || previewing || affectedCount === 0}
              >
                {saving
                  ? 'Applying…'
                  : resetToInherited
                    ? `Reset ${pluralize(affectedCount, 'person', 'people')}`
                    : `Apply to ${pluralize(affectedCount, 'person', 'people')}`}
              </button>
            </>
          ) : (
            <button
              type="button"
              id="btn-bulk-preview-impact"
              data-testid="btn-bulk-preview-impact"
              onClick={() => void handlePreviewImpact()}
              className="ledger-btn-primary"
              disabled={previewing}
            >
              {previewing ? 'Checking…' : 'Preview changes'}
            </button>
          )}
        </>
      }
    >
      <form id="bulk-apply-form" onSubmit={handleSubmit} className="space-y-5">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}

        <div>
          <label htmlFor="bulk-target-type" className="ledger-label">
            Target scope
          </label>
          <select
            id="bulk-target-type"
            data-testid="bulk-target-type"
            value={targetType}
            onChange={(e) => {
              const next = e.target.value as BulkTargetType;
              setTargetType(next);
              setPreview(null);
              if (next === 'users_in_team') {
                setParentId(
                  isTeamManager && userTeamId ? userTeamId : (manageableTeams[0]?.teamId ?? ''),
                );
              } else if (next === 'users_in_bu') {
                setParentId(manageableUnits[0]?.buId ?? '');
              } else {
                setParentId('');
              }
            }}
            className="ledger-input"
          >
            {selectedUsers.length > 0 ? (
              <option value="selected_users">
                Selected users ({selectedUsers.length})
              </option>
            ) : null}
            {isOrgAdmin ? (
              <option value="org_wide">All active users across the company</option>
            ) : null}
            <option value="users_in_team">All active users in a team</option>
            {!isTeamManager ? (
              <option value="users_in_bu">All active users in a business unit</option>
            ) : null}
          </select>
        </div>

        {targetType === 'org_wide' ? (
          <p
            data-testid="bulk-org-wide-note"
            className="rounded-xl border border-accent-border bg-accent-subtle px-3.5 py-2.5 text-small text-ink"
          >
            Applies to every active user across the organization. Preview shows exact impact before changes take effect.
          </p>
        ) : targetType === 'selected_users' ? (
          <div
            data-testid="bulk-selected-users-summary"
            className="border-y border-line py-3 text-small"
          >
            <p className="font-medium text-ink">
              Updating {pluralize(selectedUsers.length, 'selected person', 'selected people')}
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {selectedUsers.slice(0, 6).map((su) => (
                <span
                  key={su.userId}
                  className="rounded-full border border-line bg-well px-2.5 py-0.5 text-caption font-medium text-ink"
                >
                  {su.displayName}
                </span>
              ))}
              {selectedUsers.length > 6 ? (
                <span className="rounded-full bg-well px-2.5 py-0.5 font-mono-tabular text-caption text-mid">
                  +{selectedUsers.length - 6} more
                </span>
              ) : null}
            </div>
          </div>
        ) : (
          <div>
            <label htmlFor="bulk-parent-id" className="ledger-label">
              {targetType === 'users_in_team' ? 'Team' : 'Business unit'}
            </label>
            <SearchableSelect
              id="bulk-parent-id"
              testId="bulk-parent-id"
              ariaLabel={targetType === 'users_in_team' ? 'Team' : 'Business unit'}
              value={parentId}
              onChange={(next) => {
                setParentId(next);
                setPreview(null);
              }}
              options={
                targetType === 'users_in_team'
                  ? manageableTeams
                      .filter((t) => !isTeamManager || t.teamId === userTeamId)
                      .map((t) => ({
                        value: t.teamId,
                        label: `${t.name} (${t.buName})`,
                        hint: pluralize(t.userCount, 'person', 'people'),
                        searchText: `${t.name} ${t.buName} ${t.teamId}`,
                      }))
                  : manageableUnits.map((u) => ({
                      value: u.buId,
                      label: u.name,
                      hint: `${pluralize(u.teamCount, 'team')} · ${pluralize(u.userCount, 'person', 'people')}`,
                      searchText: `${u.name} ${u.buId}`,
                    }))
              }
              placeholder={targetType === 'users_in_team' ? 'Choose a team…' : 'Choose a business unit…'}
              searchPlaceholder={targetType === 'users_in_team' ? 'Search teams…' : 'Search business units…'}
            />
          </div>
        )}

        <div className="space-y-2 border-t border-line pt-4">
          <span className="ledger-label">Action</span>
          <div
            role="radiogroup"
            aria-label="Bulk cap action"
            data-testid="bulk-action-mode"
            className="grid grid-cols-1 gap-2 sm:grid-cols-2"
          >
            <button
              type="button"
              data-testid="bulk-mode-custom"
              role="radio"
              aria-checked={!resetToInherited}
              onClick={() => {
                setResetToInherited(false);
                setPreview(null);
              }}
              className={cn(
                'rounded-lg border px-3 py-2.5 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                !resetToInherited
                  ? 'border-plot bg-accent-subtle text-ink'
                  : 'border-line bg-card text-ink hover:bg-surface-hover',
              )}
            >
              <p className="text-small font-semibold text-ink">Set custom daily allowance</p>
              <p className="mt-0.5 text-caption text-mid">
                Apply an individual daily allowance override to selected users.
              </p>
            </button>
            <button
              type="button"
              data-testid="bulk-mode-reset-inherited"
              role="radio"
              aria-checked={resetToInherited}
              onClick={() => {
                setResetToInherited(true);
                setPreview(null);
              }}
              className={cn(
                'rounded-lg border px-3 py-2.5 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                resetToInherited
                  ? 'border-plot bg-accent-subtle text-ink'
                  : 'border-line bg-card text-ink hover:bg-surface-hover',
              )}
            >
              <p className="text-small font-semibold text-ink">Reset to inherited default</p>
              <p className="mt-0.5 text-caption text-mid">
                Follow company, business unit, or team defaults automatically.
              </p>
            </button>
          </div>
        </div>

        {resetToInherited ? (
          <p
            data-testid="bulk-reset-inherited-note"
            className="rounded-xl border border-line bg-paper/70 px-3.5 py-2.5 text-small text-mid"
          >
            Each selected user will switch back to <strong className="font-semibold text-ink">Default</strong> inheritance and receive their team, unit, or company daily allowance automatically.
          </p>
        ) : (
          <>
            <div className="space-y-2.5">
              <span className="ledger-label">Daily allowance</span>
              <div
                role="radiogroup"
                aria-label="Daily allowance action"
                data-testid="bulk-daily-cap-mode"
                className="grid grid-cols-1 gap-2 sm:grid-cols-3"
              >
                {(
                  [
                    {
                      id: 'set' as BulkApplyDailyCapMode,
                      label: 'Set daily allowance',
                      hint: 'Apply one daily limit to everyone',
                    },
                    {
                      id: 'keep' as BulkApplyDailyCapMode,
                      label: 'Keep current',
                      hint: 'Leave each person’s daily limit as is',
                    },
                    {
                      id: 'remove' as BulkApplyDailyCapMode,
                      label: 'Remove daily cap',
                      hint: 'Clear individual daily limits',
                    },
                  ] as const
                ).map((opt) => {
                  const selected = dailyCapMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      id={`bulk-daily-mode-${opt.id}`}
                      data-testid={`bulk-daily-mode-${opt.id}`}
                      role="radio"
                      aria-checked={selected}
                      onClick={() => {
                        setDailyCapMode(opt.id);
                        setPreview(null);
                      }}
                      className={cn(
                        'rounded-lg border px-3 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                        selected
                          ? 'border-plot bg-accent-subtle text-ink'
                          : 'border-line bg-card text-ink hover:bg-surface-hover',
                      )}
                    >
                      <p className="text-small font-semibold text-ink">{opt.label}</p>
                      <p className="mt-0.5 text-caption text-mid">{opt.hint}</p>
                    </button>
                  );
                })}
              </div>

              {dailyCapMode === 'set' ? (
                <div className="pt-1">
                  <label htmlFor="bulk-daily" className="ledger-label">
                    Daily allowance (USD)
                  </label>
                  <input
                    id="bulk-daily"
                    data-testid="bulk-daily-input"
                    type="number"
                    min="0"
                    step="1"
                    required
                    placeholder="25"
                    value={dailyUsd}
                    onChange={(e) => {
                      setDailyUsd(e.target.value);
                      setPreview(null);
                    }}
                    className="ledger-input font-mono-tabular"
                  />
                  <p className="ledger-hint">Resets at midnight. Set to $0 to pause new requests.</p>
                </div>
              ) : null}
            </div>

            <details
              open={!monthlyUncapped}
              data-testid="bulk-optional-monthly"
              className="rounded-xl border border-line bg-paper/50 px-3.5 py-2.5"
            >
              <summary className="cursor-pointer select-none text-small font-medium text-mid hover:text-ink">
                Optional monthly personal ceiling
                {!monthlyUncapped && monthlyUsd ? (
                  <span className="ml-2 font-mono-tabular text-caption text-plot">
                    (${monthlyUsd}/mo)
                  </span>
                ) : (
                  <span className="ml-2 text-caption text-muted">(Off by default)</span>
                )}
              </summary>
              <div className="mt-3 space-y-2.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-small text-ink">
                  <input
                    type="checkbox"
                    checked={!monthlyUncapped}
                    onChange={(e) => {
                      const enabled = e.target.checked;
                      setMonthlyUncapped(!enabled);
                      if (enabled && !monthlyUsd.trim()) setMonthlyUsd('200');
                      setPreview(null);
                    }}
                    className="rounded border-line accent-plot"
                  />
                  Set a separate monthly personal ceiling
                </label>
                {!monthlyUncapped ? (
                  <div>
                    <label htmlFor="bulk-monthly" className="ledger-label">
                      Monthly personal ceiling (USD)
                    </label>
                    <input
                      id="bulk-monthly"
                      type="number"
                      min="0"
                      step="1"
                      required
                      value={monthlyUsd}
                      placeholder="200"
                      onChange={(e) => {
                        setMonthlyUsd(e.target.value);
                        setPreview(null);
                      }}
                      className="ledger-input font-mono-tabular"
                    />
                  </div>
                ) : null}
              </div>
            </details>
          </>
        )}

        {preview ? (
          <div
            data-testid="bulk-apply-preview"
            className="space-y-3 border-t border-line pt-4 text-small"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-body font-semibold text-ink">Preview</span>
              <span className="font-mono-tabular text-small font-medium text-plot">
                {pluralize(affectedCount, 'active person', 'active people')} affected
              </span>
            </div>

            {(preview.customCapsOverriddenCount ?? 0) > 0 ? (
              <p className="text-small text-status-alert">
                {pluralize(preview.customCapsOverriddenCount ?? 0, 'person', 'people')} currently
                have custom caps that will be {resetToInherited ? 'reset to inherited defaults' : 'replaced'}.
              </p>
            ) : null}

            {preview.sampleUsers && preview.sampleUsers.length > 0 ? (
              <ul className="divide-y divide-line rounded-xl border border-line bg-card">
                {preview.sampleUsers.slice(0, 6).map((su) => (
                  <li
                    key={su.userId}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-caption"
                  >
                    <span className="flex items-center gap-2 text-small font-medium text-ink">
                      <Face name={su.displayName} size={24} />
                      {su.displayName}
                    </span>
                    <span className="font-mono-tabular text-mid">
                      Daily:{' '}
                      {su.currentDailyUsdLimit === null
                        ? 'None'
                        : `${formatDisplayCurrency(su.currentDailyUsdLimit, { decimals: 0 })}/d`}{' '}
                      →{' '}
                      <strong className="font-semibold text-ink">
                        {su.nextDailyUsdLimit === null
                          ? 'None'
                          : `${formatDisplayCurrency(su.nextDailyUsdLimit, { decimals: 0 })}/d`}
                      </strong>
                      {!resetToInherited && !monthlyUncapped ? (
                        <>
                          {' · Monthly: '}
                          {su.currentMonthlyUncapped
                            ? 'None'
                            : formatDisplayCurrency(su.currentMonthlyUsdLimit, { decimals: 0 })}{' '}
                          →{' '}
                          <strong className="font-semibold text-ink">
                            {formatDisplayCurrency(su.nextMonthlyUsdLimit, { decimals: 0 })}
                          </strong>
                        </>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-small text-muted">No active users match this selection.</p>
            )}
          </div>
        ) : null}
      </form>
    </SlideOverDrawer>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { countOf, type AccessReviewScopeType } from '@agy/shared';
import { createAccessReviewCampaign, type EnrichedAccessReviewWithItems } from '../../api/client';
import { useSession } from '../../session';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { useToast } from '../ToastProvider';
import { SearchableSelect } from '../ui/SearchableSelect';

function getDefaultQuarterLabel(): string {
  const now = new Date();
  const q = Math.floor(now.getUTCMonth() / 3) + 1;
  return `${now.getUTCFullYear()}-Q${q}`;
}

/** The form behind "Start access review". */
export function ReviewStartDrawer({
  open,
  onClose,
  onStarted,
}: {
  open: boolean;
  onClose: () => void;
  onStarted: (review: EnrichedAccessReviewWithItems) => void;
}) {
  const { role, tree } = useSession();
  const { pushToast } = useToast();
  const isBuAdmin = role === 'bu_admin';
  const [campaignName, setCampaignName] = useState('');
  const [quarterLabel, setQuarterLabel] = useState(getDefaultQuarterLabel);
  const [scopeType, setScopeType] = useState<AccessReviewScopeType>(isBuAdmin ? 'bu' : 'org');
  const [scopeId, setScopeId] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [launching, setLaunching] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);

  const buOptions = useMemo(
    () => (tree?.organizations?.[0]?.businessUnits ?? []).filter((b) => b.active),
    [tree],
  );
  const teamOptions = useMemo(
    () =>
      buOptions.flatMap((b) =>
        b.teams
          .filter((t) => t.active)
          .map((t) => ({ teamId: t.teamId, name: t.name, buName: b.name })),
      ),
    [buOptions],
  );

  useEffect(() => {
    if (!open) return;
    const q = getDefaultQuarterLabel();
    setQuarterLabel(q);
    setCampaignName(`${q} access review`);
    setScopeType(isBuAdmin ? 'bu' : 'org');
    setScopeId(isBuAdmin ? (buOptions[0]?.buId ?? '') : '');
    setDueDate('');
    setLaunchError(null);
  }, [open, isBuAdmin, buOptions]);

  async function handleLaunchSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLaunchError(null);
    if (campaignName.trim().length < 2) {
      setLaunchError('Enter a name for this review.');
      return;
    }
    if ((scopeType === 'bu' || scopeType === 'team') && !scopeId) {
      setLaunchError(`Select a ${scopeType === 'bu' ? 'business unit' : 'team'}.`);
      return;
    }
    setLaunching(true);
    try {
      const created = await createAccessReviewCampaign({
        name: campaignName.trim(),
        quarterLabel: quarterLabel.trim() || getDefaultQuarterLabel(),
        scopeType,
        ...(scopeId ? { scopeId } : {}),
        dueDate: dueDate.trim() || null,
      });
      onClose();
      pushToast({
        variant: 'success',
        title: `Started "${created.name}"`,
        description: `${countOf(created.items.length, 'person', 'people')} to check.`,
      });
      onStarted(created);
    } catch (err) {
      setLaunchError(err instanceof Error ? err.message : 'Unable to start access review.');
    } finally {
      setLaunching(false);
    }
  }

  return (
    <SlideOverDrawer
      open={open}
      onClose={() => !launching && onClose()}
      title="Start access review"
      subtitle="Lists everyone with an account as they are today, so you can keep or remove access one by one."
      testId="launch-access-review-drawer"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            disabled={launching}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="submit"
            form="launch-access-review-form"
            data-testid="btn-submit-access-review"
            disabled={launching}
            className="ledger-btn-primary"
          >
            {launching ? 'Starting…' : 'Start review'}
          </button>
        </>
      }
    >
      <form id="launch-access-review-form" onSubmit={handleLaunchSubmit} className="space-y-4">
        {launchError ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
          >
            {launchError}
          </div>
        ) : null}

        <div>
          <label htmlFor="ar-name" className="ledger-label">
            Review name
          </label>
          <input
            id="ar-name"
            data-testid="ar-name"
            type="text"
            required
            minLength={2}
            maxLength={160}
            value={campaignName}
            onChange={(e) => setCampaignName(e.target.value)}
            className="ledger-input"
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="ar-quarter" className="ledger-label">
              Quarter
            </label>
            <input
              id="ar-quarter"
              data-testid="ar-quarter"
              type="text"
              placeholder="2026-Q4"
              value={quarterLabel}
              onChange={(e) => setQuarterLabel(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>

          <div>
            <label htmlFor="ar-due-date" className="ledger-label">
              Due date (optional)
            </label>
            <input
              id="ar-due-date"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="ar-scope-type" className="ledger-label">
              Scope
            </label>
            <select
              id="ar-scope-type"
              value={scopeType}
              onChange={(e) => {
                const next = e.target.value as AccessReviewScopeType;
                setScopeType(next);
                if (next === 'bu') setScopeId(buOptions[0]?.buId ?? '');
                else if (next === 'team') setScopeId(teamOptions[0]?.teamId ?? '');
                else setScopeId('');
              }}
              className="ledger-input"
            >
              {!isBuAdmin ? <option value="org">Whole organization</option> : null}
              <option value="bu">Business unit</option>
              <option value="team">Team</option>
            </select>
          </div>

          {scopeType === 'bu' ? (
            <div>
              <label htmlFor="ar-scope-bu" className="ledger-label">
                Business unit
              </label>
              <SearchableSelect
                id="ar-scope-bu"
                testId="ar-scope-bu"
                ariaLabel="Business unit"
                value={scopeId}
                onChange={setScopeId}
                options={buOptions.map((b) => ({
                  value: b.buId,
                  label: b.name,
                  searchText: `${b.name} ${b.buId}`,
                }))}
                placeholder="Select unit…"
                searchPlaceholder="Search business units…"
              />
            </div>
          ) : scopeType === 'team' ? (
            <div>
              <label htmlFor="ar-scope-team" className="ledger-label">
                Team
              </label>
              <SearchableSelect
                id="ar-scope-team"
                testId="ar-scope-team"
                ariaLabel="Team"
                value={scopeId}
                onChange={setScopeId}
                options={teamOptions.map((t) => ({
                  value: t.teamId,
                  label: `${t.buName} / ${t.name}`,
                  searchText: `${t.buName} ${t.name} ${t.teamId}`,
                }))}
                placeholder="Select team…"
                searchPlaceholder="Search teams…"
              />
            </div>
          ) : null}
        </div>
      </form>
    </SlideOverDrawer>
  );
}

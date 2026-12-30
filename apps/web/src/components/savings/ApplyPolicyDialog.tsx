import { useEffect, useMemo, useRef, useState } from 'react';
import type { ScopeType } from '@agy/shared';
import { bulkApplyBudget, type BulkApplyCapResponse } from '../../api/client';
import { useSession } from '../../session';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { SearchableSelect } from '../ui/SearchableSelect';
import { formatMoney } from '../viz';
import {
  DEFAULT_CAP_ONLY_LOWER,
  buildBulkCapApplyPayload,
  countRaisedSampleUsers,
  formatCapApplySummary,
  type BulkCapApplyPayload,
} from './plan';

type TargetKind = 'bu' | 'team' | 'user';

export interface BulkApplySkippedUser {
  userId: string;
  email: string;
  displayName: string;
  currentMonthlyUsdLimit: number;
}

export type ApplyPolicyPreviewResponse = BulkApplyCapResponse & {
  skippedLowerCount?: number;
  skippedUsers?: BulkApplySkippedUser[];
};

/** Turns the plan into real monthly limits. Shows who is affected before anything changes. */
export function ApplyPolicyDialog({
  scopeType,
  scopeId,
  scopeName,
  suggestedCapUsd,
  suggestedCheaperPct,
  capSavingsUsd,
  targetEconomyModelName: _targetEconomyModelName,
  onClose,
  onApplied,
}: {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  suggestedCapUsd: number;
  suggestedCheaperPct: number;
  capSavingsUsd: number;
  targetEconomyModelName: string;
  onClose: () => void;
  onApplied: () => void;
}) {
  const { tree, role, buId, teamId, reloadTree } = useSession();
  const { pushToast } = useToast();

  // Scope options filtered cleanly by role so no user can ever pick a forbidden target.
  const buOptions = useMemo(() => {
    if (role === 'team_manager') return [];
    const org = tree?.organizations?.[0];
    const active = (org?.businessUnits ?? []).filter((b) => b.active);
    if (role === 'bu_admin' && buId) {
      return active.filter((b) => b.buId === buId);
    }
    return active;
  }, [tree, role, buId]);

  const teamOptions = useMemo(() => {
    const org = tree?.organizations?.[0];
    const allTeams = (org?.businessUnits ?? [])
      .filter((b) => b.active)
      .flatMap((bu) =>
        bu.teams
          .filter((t) => t.active)
          .map((t) => ({ teamId: t.teamId, name: t.name, buId: bu.buId, buName: bu.name })),
      );
    if (role === 'team_manager' && teamId) {
      return allTeams.filter((t) => t.teamId === teamId);
    }
    if (role === 'bu_admin' && buId) {
      return allTeams.filter((t) => t.buId === buId);
    }
    return allTeams;
  }, [tree, role, buId, teamId]);

  // Starts with the scope of the page when this person may change it, otherwise with the first one they may change.
  const [start] = useState<{ kind: TargetKind; id: string }>(() => {
    if (scopeType === 'user' && scopeId) return { kind: 'user', id: scopeId };
    if (scopeType === 'team' && teamOptions.some((t) => t.teamId === scopeId)) return { kind: 'team', id: scopeId };
    if (scopeType === 'bu' && buOptions.some((b) => b.buId === scopeId)) return { kind: 'bu', id: scopeId };
    if (buOptions[0]) return { kind: 'bu', id: buOptions[0].buId };
    return teamOptions[0] ? { kind: 'team', id: teamOptions[0].teamId } : { kind: 'bu', id: '' };
  });
  const [applyTargetKind, setApplyTargetKind] = useState<TargetKind>(start.kind);
  const [applyTargetId, setApplyTargetId] = useState(start.id);
  const [applyMonthlyCapUsd, setApplyMonthlyCapUsd] = useState(String(suggestedCapUsd));
  const [applyDowngradePct, setApplyDowngradePct] = useState(String(suggestedCheaperPct));
  const [onlyLower, setOnlyLower] = useState<boolean>(DEFAULT_CAP_ONLY_LOWER);
  const [applyPreview, setApplyPreview] = useState<ApplyPolicyPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [applySubmitting, setApplySubmitting] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  function buildBulkPayload(dryRun: boolean): BulkCapApplyPayload {
    return buildBulkCapApplyPayload({
      targetKind: applyTargetKind,
      targetId: applyTargetId,
      monthlyUsdLimit: Number(applyMonthlyCapUsd),
      downgradePct: Number(applyDowngradePct),
      dryRun,
      onlyLower,
    });
  }

  async function runPreview() {
    setApplyError(null);
    setPreviewLoading(true);
    try {
      const payload = buildBulkPayload(true);
      const preview: ApplyPolicyPreviewResponse = await bulkApplyBudget(payload);
      setApplyPreview(preview);
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : 'Could not preview who would be affected.');
      setApplyPreview(null);
    } finally {
      setPreviewLoading(false);
    }
  }

  // The first preview starts by itself.
  const started = useRef(false);
  const runPreviewRef = useRef(runPreview);
  runPreviewRef.current = runPreview;
  useEffect(() => {
    if (started.current || !start.id) return;
    started.current = true;
    void runPreviewRef.current();
  }, [start.id]);

  async function handleConfirmApply() {
    setApplyError(null);
    setApplySubmitting(true);
    try {
      const payload = buildBulkPayload(false);
      const res: ApplyPolicyPreviewResponse = await bulkApplyBudget(payload);
      const count = res.updatedCount ?? res.affectedCount ?? res.affectedUserCount ?? 0;
      const skipped = res.skippedLowerCount ?? 0;
      const skippedNote =
        skipped > 0
          ? ` ${pluralize(skipped, 'person', 'people')} already below this cap stayed unchanged.`
          : '';
      pushToast({
        variant: 'success',
        title: `Policy applied to ${pluralize(count, 'user', 'users')}`,
        description: `Monthly limit set to ${formatMoney(payload.monthlyUsdLimit)}, downgrade threshold set to ${payload.downgradePct}%.${skippedNote}`,
      });
      await reloadTree();
      onApplied();
      onClose();
    } catch (err) {
      setApplyError(err instanceof Error ? err.message : 'Policy could not be applied.');
    } finally {
      setApplySubmitting(false);
    }
  }

  const affectedPreviewCount = applyPreview?.affectedCount ?? applyPreview?.affectedUserCount ?? 0;
  const skippedLowerCount = applyPreview?.skippedLowerCount ?? 0;
  const previewSampleUsers = applyPreview?.sampleUsers ?? [];
  const raisedSampleCount = !onlyLower ? countRaisedSampleUsers(previewSampleUsers) : 0;
  const impactSummary = applyPreview
    ? formatCapApplySummary({
        affectedCount: affectedPreviewCount,
        skippedLowerCount,
        onlyLower,
      })
    : null;

  return (
    <Dialog
      title="Apply monthly limit policy"
      testId="whatif-apply-modal"
      busy={applySubmitting || previewLoading}
      onClose={onClose}
      footer={
        <>
          <button type="button" disabled={applySubmitting || previewLoading} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="button"
            data-testid="btn-whatif-dryrun-preview"
            disabled={previewLoading || applySubmitting || !applyTargetId}
            onClick={() => void runPreview()}
            className="ledger-btn-secondary"
          >
            {previewLoading ? 'Checking…' : 'Preview impact'}
          </button>
          <button
            type="button"
            data-testid="btn-whatif-confirm-apply"
            disabled={!applyPreview || affectedPreviewCount === 0 || applySubmitting || previewLoading || !applyTargetId}
            onClick={() => void handleConfirmApply()}
            className="ledger-btn-primary"
          >
            {applySubmitting ? 'Applying…' : `Apply to ${pluralize(affectedPreviewCount, 'user', 'users')}`}
          </button>
        </>
      }
    >
      <div className="space-y-4 text-body">
        <p className="text-small text-mid">
          Select who this monthly limit applies to. By default, only limits above this cap are
          lowered. Daily limits remain unchanged, and you can review affected users before
          confirming.
        </p>

        {applyError ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
          >
            {applyError}
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="whatif-target-kind" className="ledger-label">
              Scope level
            </label>
            <select
              id="whatif-target-kind"
              value={applyTargetKind}
              onChange={(e) => {
                const nextKind = e.target.value as 'bu' | 'team' | 'user';
                setApplyTargetKind(nextKind);
                setApplyPreview(null);
                if (nextKind === 'bu') setApplyTargetId(buOptions[0]?.buId ?? '');
                else if (nextKind === 'team') setApplyTargetId(teamOptions[0]?.teamId ?? '');
                else setApplyTargetId(scopeType === 'user' ? scopeId : '');
              }}
              className="ledger-input"
            >
              {buOptions.length > 0 ? <option value="bu">Business unit</option> : null}
              {teamOptions.length > 0 ? <option value="team">Team</option> : null}
              {scopeType === 'user' && scopeId ? (
                <option value="user">Selected user ({scopeName})</option>
              ) : null}
            </select>
          </div>

          <div>
            <label htmlFor="whatif-target-id" className="ledger-label">
              {applyTargetKind === 'bu'
                ? 'Business unit'
                : applyTargetKind === 'team'
                  ? 'Team'
                  : 'User'}
            </label>
            {applyTargetKind === 'bu' ? (
              <SearchableSelect
                id="whatif-target-id"
                testId="whatif-target-id"
                ariaLabel="Business unit"
                value={applyTargetId}
                onChange={(next) => {
                  setApplyTargetId(next);
                  setApplyPreview(null);
                }}
                options={buOptions.map((b) => ({
                  value: b.buId,
                  label: b.name,
                  searchText: `${b.name} ${b.buId}`,
                }))}
                placeholder="Select a business unit…"
                searchPlaceholder="Search business units…"
              />
            ) : applyTargetKind === 'team' ? (
              <SearchableSelect
                id="whatif-target-id"
                testId="whatif-target-id"
                ariaLabel="Team"
                value={applyTargetId}
                onChange={(next) => {
                  setApplyTargetId(next);
                  setApplyPreview(null);
                }}
                options={teamOptions.map((t) => ({
                  value: t.teamId,
                  label: `${t.buName} / ${t.name}`,
                  searchText: `${t.buName} ${t.name} ${t.teamId}`,
                }))}
                placeholder="Select a team…"
                searchPlaceholder="Search teams…"
              />
            ) : (
              <input
                id="whatif-target-id"
                type="text"
                readOnly
                value={scopeName}
                className="ledger-input bg-well text-mid"
              />
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="whatif-apply-monthly-cap" className="ledger-label">
              Monthly limit per user (USD)
            </label>
            <input
              id="whatif-apply-monthly-cap"
              data-testid="whatif-apply-monthly-cap"
              type="number"
              min="0"
              step="1"
              value={applyMonthlyCapUsd}
              onChange={(e) => {
                setApplyMonthlyCapUsd(e.target.value);
                setApplyPreview(null);
              }}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="whatif-apply-downgrade-pct" className="ledger-label">
              Downgrade threshold (%)
            </label>
            <input
              id="whatif-apply-downgrade-pct"
              data-testid="whatif-apply-downgrade-pct"
              type="number"
              min="50"
              max="100"
              step="5"
              value={applyDowngradePct}
              onChange={(e) => {
                setApplyDowngradePct(e.target.value);
                setApplyPreview(null);
              }}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="rounded-xl border border-line bg-paper px-3 py-2.5">
          <label className="flex cursor-pointer items-start gap-2.5 text-small text-ink">
            <input
              id="whatif-apply-only-lower"
              data-testid="whatif-only-lower-checkbox"
              type="checkbox"
              checked={onlyLower}
              onChange={(e) => {
                setOnlyLower(e.target.checked);
                setApplyPreview(null);
              }}
              className="mt-0.5 size-4 shrink-0 rounded accent-[var(--plot-fill)]"
            />
            <span>
              <span className="font-medium text-ink">Only lower limits</span>
              <span className="block text-caption text-muted">
                People already below this monthly cap stay unchanged.
              </span>
            </span>
          </label>
          {!onlyLower ? (
            <p
              data-testid="whatif-raise-warning"
              className="mt-2 pl-6 text-caption text-status-alert"
            >
              People whose current monthly limit is below this cap will be raised to the new limit.
              Run preview impact again before applying.
            </p>
          ) : null}
        </div>

        <p className="text-small text-muted">
          Applies per-user monthly limits and the downgrade threshold only. Model routing, prompt caching, and reasoning sliders are estimates.
          {capSavingsUsd > 0 ? (
            <>
              {' '}Estimated limit savings:{' '}
              <strong className="font-mono-tabular text-positive">
                {formatMoney(capSavingsUsd)} / month
              </strong>.
            </>
          ) : null}
        </p>

        {applyPreview ? (
          <div
            data-testid="whatif-dryrun-preview"
            className="space-y-2.5 border-t border-line pt-3 text-small"
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-semibold text-ink">Impact preview</span>
              <span
                data-testid="whatif-affected-count"
                className="font-mono-tabular font-semibold text-plot"
              >
                {pluralize(affectedPreviewCount, 'user', 'users')} affected
              </span>
            </div>

            {impactSummary ? (
              <p data-testid="whatif-only-lower-summary" className="text-small text-mid">
                {impactSummary}
              </p>
            ) : null}

            {!onlyLower && raisedSampleCount > 0 ? (
              <p data-testid="whatif-raised-sample-note" className="text-small text-status-alert">
                At least {pluralize(raisedSampleCount, 'person', 'people')} in this preview would
                get a higher monthly limit.
              </p>
            ) : null}

            {(applyPreview.customCapsOverriddenCount ?? 0) > 0 ? (
              <p className="text-small text-status-alert">
                {pluralize(applyPreview.customCapsOverriddenCount ?? 0, 'user', 'users')}{' '}
                {(applyPreview.customCapsOverriddenCount ?? 0) === 1
                  ? 'currently has a custom limit that will be replaced.'
                  : 'currently have custom limits that will be replaced.'}
              </p>
            ) : null}

            {previewSampleUsers.length > 0 ? (
              <ul className="divide-y divide-line border-t border-line">
                {previewSampleUsers.slice(0, 5).map((u) => (
                  <li
                    key={u.userId}
                    className="flex items-baseline justify-between gap-3 py-1.5"
                  >
                    <span className="font-medium text-ink">{u.displayName}</span>
                    <span className="shrink-0 font-mono-tabular text-mid">
                      {u.currentMonthlyUncapped
                        ? 'Uncapped'
                        : formatMoney(u.currentMonthlyUsdLimit)}{' '}
                      →{' '}
                      <strong className="text-ink">{formatMoney(u.nextMonthlyUsdLimit)}</strong>
                    </span>
                  </li>
                ))}
              </ul>
            ) : skippedLowerCount > 0 ? (
              <p data-testid="whatif-all-below-cap" className="text-small text-muted">
                Everyone in this scope is already below this cap. No limits will change.
              </p>
            ) : (
              <p className="text-small text-muted">
                No active users found in the selected scope.
              </p>
            )}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

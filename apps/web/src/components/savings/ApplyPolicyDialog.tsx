import { useEffect, useMemo, useRef, useState } from 'react';
import type { ScopeType } from '@agy/shared';
import { bulkApplyBudget, type BulkApplyCapResponse } from '../../api/client';
import { useSession } from '../../session';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';
import { SearchableSelect } from '../ui/SearchableSelect';
import { formatMoney } from '../viz';

type TargetKind = 'bu' | 'team' | 'user';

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
  const [applyPreview, setApplyPreview] = useState<BulkApplyCapResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [applySubmitting, setApplySubmitting] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  function buildBulkPayload(dryRun: boolean) {
    const kind = applyTargetKind;
    const id = applyTargetId.trim();
    const monthlyUsdLimit = Number(applyMonthlyCapUsd);
    const downgradePct = Math.max(
      50,
      Math.min(100, Math.round(Number(applyDowngradePct) || 90)),
    );
    if (!Number.isFinite(monthlyUsdLimit) || monthlyUsdLimit < 0) {
      throw new Error('Monthly limit per person must be zero or a positive number.');
    }
    if (!id) {
      throw new Error('Choose a unit or team to apply this policy to.');
    }
    return {
      ...(kind === 'bu'
        ? { buId: id }
        : kind === 'team'
          ? { teamId: id }
          : { userIds: [id] }),
      monthlyUsdLimit,
      dailyCapMode: 'keep' as const,
      downgradePct,
      hardStopPct: 100,
      dryRun,
    };
  }

  async function runPreview() {
    setApplyError(null);
    setPreviewLoading(true);
    try {
      const payload = buildBulkPayload(true);
      const preview = await bulkApplyBudget(payload);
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
      const res = await bulkApplyBudget(payload);
      const count = res.updatedCount ?? res.affectedCount ?? res.affectedUserCount ?? 0;
      pushToast({
        variant: 'success',
        title: `Policy applied to ${pluralize(count, 'person', 'people')}`,
        description: `Monthly limit set to ${formatMoney(payload.monthlyUsdLimit)}, moving to a cheaper model at ${payload.downgradePct}%.`,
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

  return (
    <Dialog
      title="Apply monthly cap policy"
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
            disabled={!applyPreview || applySubmitting || previewLoading || !applyTargetId}
            onClick={() => void handleConfirmApply()}
            className="ledger-btn-primary"
          >
            {applySubmitting ? 'Applying…' : `Apply to ${pluralize(affectedPreviewCount, 'person', 'people')}`}
          </button>
        </>
      }
    >
      <div className="space-y-4 text-body">
        <p className="text-small text-mid">
          Choose who this monthly limit applies to. Daily limits stay unchanged, and you can
          review the exact list of affected people before confirming.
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
                <option value="user">Selected person ({scopeName})</option>
              ) : null}
            </select>
          </div>

          <div>
            <label htmlFor="whatif-target-id" className="ledger-label">
              {applyTargetKind === 'bu'
                ? 'Business unit'
                : applyTargetKind === 'team'
                  ? 'Team'
                  : 'Person'}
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
                placeholder="Choose a unit…"
                searchPlaceholder="Search units…"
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
                placeholder="Choose a team…"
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
              Monthly limit per person (USD)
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
              Move to cheaper model at (%)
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

        <p className="text-small text-muted">
          This sets per-person monthly caps and the cheaper-model threshold only (model routing, prompt caching, and reasoning sliders are estimates).
          {capSavingsUsd > 0 ? (
            <>
              {' '}Estimated cap savings:{' '}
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
                {pluralize(affectedPreviewCount, 'person', 'people')} affected
              </span>
            </div>

            {(applyPreview.customCapsOverriddenCount ?? 0) > 0 ? (
              <p className="text-small text-status-alert">
                {pluralize(applyPreview.customCapsOverriddenCount ?? 0, 'person', 'people')}{' '}
                {(applyPreview.customCapsOverriddenCount ?? 0) === 1
                  ? 'currently has a custom cap that will be replaced.'
                  : 'currently have custom caps that will be replaced.'}
              </p>
            ) : null}

            {applyPreview.sampleUsers && applyPreview.sampleUsers.length > 0 ? (
              <ul className="divide-y divide-line border-t border-line">
                {applyPreview.sampleUsers.slice(0, 5).map((u) => (
                  <li
                    key={u.userId}
                    className="flex items-baseline justify-between gap-3 py-1.5"
                  >
                    <span className="font-medium text-ink">{u.displayName}</span>
                    <span className="shrink-0 font-mono-tabular text-mid">
                      {u.currentMonthlyUncapped
                        ? 'No cap'
                        : formatMoney(u.currentMonthlyUsdLimit)}{' '}
                      →{' '}
                      <strong className="text-ink">{formatMoney(u.nextMonthlyUsdLimit)}</strong>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-small text-muted">
                No active people found in the selected scope.
              </p>
            )}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

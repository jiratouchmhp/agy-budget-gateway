import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Download, Link2, X } from 'lucide-react';
import type { EvalRun, EvalRunDetail } from '@agy/shared';
import { getEvalRunExportCsvUrl, isEvalRunActive } from '../../../api/evals';
import { useDisplayCurrency } from '../../../session';
import { formatDateTime, formatUsdSubtitle, pluralize } from '../../../utils/format';
import { downloadExportFile } from '../../costs/costsUtils';
import { Chip } from '../../ui/Chip';
import { SearchableSelect, type SearchableOption } from '../../ui/SearchableSelect';
import { PHASE_CHIP, phaseChip, runPhase, usd } from './evalModel';
import { buildRunShareUrl } from './useEvaluations';

const COPIED_RESET_MS = 2000;

function day(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(d);
}

/** Other completed runs that can be compared side by side against the selected run. */
export function comparableRuns(runs: readonly EvalRun[], currentRunId: string): EvalRun[] {
  return runs.filter((r) => r.runId !== currentRunId && r.status === 'completed');
}

/** Copies the shareable `?run=<runId>` link to the clipboard. Returns true when copied. */
export async function copyRunLink(runId: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.writeText !== 'function') {
    return false;
  }
  try {
    await navigator.clipboard.writeText(buildRunShareUrl(runId));
    return true;
  } catch {
    return false;
  }
}

/** Which run is on the page, how large it was and what it cost. */
export function RunBar({
  run,
  runs,
  opening,
  onOpen,
  compareRunId = null,
  comparing = false,
  onCompare,
  onCopyError,
  onExportError,
  children,
}: {
  run: EvalRunDetail | null;
  runs: readonly EvalRun[];
  opening: boolean;
  onOpen: (runId: string) => void;
  compareRunId?: string | null;
  comparing?: boolean;
  onCompare?: (runId: string | null) => void;
  onCopyError?: () => void;
  onExportError?: (message: string) => void;
  /** Buttons on the right. */
  children?: ReactNode;
}) {
  const { currency, rate } = useDisplayCurrency();
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setCopied(false);
    setExportError(null);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [run?.runId]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const phase = run ? phaseChip(run) : null;
  const list = run && !runs.some((r) => r.runId === run.runId) ? [run, ...runs] : runs;
  const compareCandidates = useMemo(
    () => (run && !isEvalRunActive(run.status) ? comparableRuns(list, run.runId) : []),
    [list, run],
  );
  const compareOptions = useMemo<SearchableOption[]>(() => {
    if (compareCandidates.length === 0) return [];
    const items: SearchableOption[] = compareCandidates.map((r) => ({
      value: r.runId,
      label: `${r.suiteName ?? r.suiteId} · ${day(r.createdAt)}`,
      hint: `${formatDateTime(r.createdAt)} · ${pluralize(r.totalTrials, 'attempt')} · ${usd(r.totalCostUsd)}`,
    }));
    return compareRunId
      ? [{ value: '', label: 'Stop comparing', hint: 'Show this run only' }, ...items]
      : items;
  }, [compareCandidates, compareRunId, currency, rate]);

  async function handleCopy() {
    if (!run) return;
    const ok = await copyRunLink(run.runId);
    if (!ok) {
      setCopied(false);
      onCopyError?.();
      return;
    }
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, COPIED_RESET_MS);
  }

  async function handleExport() {
    if (!run || exporting) return;
    setExporting(true);
    setExportError(null);
    const safeId = run.runId.replace(/[^a-zA-Z0-9._-]/g, '_');
    try {
      const result = await downloadExportFile(getEvalRunExportCsvUrl(run.runId), `eval-run-${safeId}.csv`);
      if (!result.ok) {
        setExportError(result.error);
        onExportError?.(result.error);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'The export could not be downloaded. Please try again.';
      setExportError(message);
      onExportError?.(message);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2.5" data-testid="eval-run-bar">
      {run && phase ? (
        <>
          <SearchableSelect
            testId="eval-run-selector"
            ariaLabel="Evaluation run"
            value={run.runId}
            onChange={onOpen}
            disabled={opening}
            options={list.map((r) => ({
              value: r.runId,
              label: `${r.suiteName ?? r.suiteId} · ${day(r.createdAt)}`,
              hint: `${formatDateTime(r.createdAt)} · ${pluralize(r.totalTrials, 'attempt')} · ${usd(r.totalCostUsd)} · ${PHASE_CHIP[runPhase(r)].label}`,
            }))}
            searchPlaceholder="Search runs…"
            className="w-full sm:w-[320px]"
          />
          {onCompare && compareOptions.length > 0 ? (
            <div className="flex w-full items-center gap-1.5 sm:w-auto">
              <SearchableSelect
                testId="eval-run-compare-selector"
                ariaLabel="Compare with another run"
                value={compareRunId ?? ''}
                onChange={(next) => onCompare(next || null)}
                disabled={opening || comparing}
                placeholder="Compare with..."
                searchPlaceholder="Search completed runs..."
                options={compareOptions}
                className="w-full sm:w-[230px]"
              />
              {compareRunId ? (
                <button
                  type="button"
                  data-testid="btn-clear-eval-compare"
                  aria-label="Clear comparison"
                  onClick={() => onCompare(null)}
                  className="grid size-9 shrink-0 place-items-center rounded-lg border border-line bg-card text-muted transition-colors hover:bg-well hover:text-ink"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}
          <Chip title={run.harness === 'agy' ? `Run by Antigravity CLI ${run.harnessVersion ?? ''}`.trim() : undefined}>
            {pluralize(run.cases.length, 'task')} × {pluralize(run.attempts, 'try', 'tries')}
          </Chip>
          {run.harness === 'agy' ? null : <Chip title="Made before evaluations used the Antigravity CLI">Older run</Chip>}
          <Chip tone={phase.tone} title={formatUsdSubtitle(run.totalCostUsd) ?? undefined}>
            {phase.label} · {usd(run.totalCostUsd)}
          </Chip>
        </>
      ) : null}
      <div className="ml-auto flex flex-wrap items-center gap-2 max-sm:ml-0">
        {run ? (
          <>
            <button
              type="button"
              data-testid="btn-copy-eval-link"
              aria-label="Copy link to this run"
              onClick={() => void handleCopy()}
              className="ledger-btn-secondary"
            >
              {copied ? (
                <Check className="size-3.5 text-good" aria-hidden="true" />
              ) : (
                <Link2 className="size-3.5" aria-hidden="true" />
              )}
              {copied ? 'Copied' : 'Copy link'}
            </button>
            <button
              type="button"
              data-testid="btn-export-eval-csv"
              aria-label="Export results as CSV"
              aria-busy={exporting}
              disabled={exporting}
              onClick={() => void handleExport()}
              className="ledger-btn-secondary"
            >
              <Download className="size-3.5" aria-hidden="true" />
              {exporting ? 'Exporting…' : 'Export CSV'}
            </button>
          </>
        ) : null}
        {children}
      </div>
      {exportError ? (
        <p role="alert" data-testid="eval-export-error" className="w-full text-small text-bad">
          {exportError}
        </p>
      ) : null}
    </div>
  );
}

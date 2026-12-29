import type { ReactNode } from 'react';
import type { EvalRun, EvalRunDetail } from '@agy/shared';
import { formatDateTime, pluralize } from '../../../utils/format';
import { Chip } from '../../ui/Chip';
import { SearchableSelect } from '../../ui/SearchableSelect';
import { PHASE_CHIP, phaseChip, runPhase, usd } from './evalModel';

function day(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(d);
}

/** Which run is on the page, how large it was and what it cost. */
export function RunBar({
  run,
  runs,
  opening,
  onOpen,
  children,
}: {
  run: EvalRunDetail | null;
  runs: readonly EvalRun[];
  opening: boolean;
  onOpen: (runId: string) => void;
  /** Buttons on the right. */
  children?: ReactNode;
}) {
  const phase = run ? phaseChip(run) : null;
  const list = run && !runs.some((r) => r.runId === run.runId) ? [run, ...runs] : runs;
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
            className="w-full sm:w-[340px]"
          />
          <Chip title={run.harness === 'agy' ? `Run by Antigravity CLI ${run.harnessVersion ?? ''}`.trim() : undefined}>
            {pluralize(run.cases.length, 'task')} × {pluralize(run.attempts, 'try', 'tries')}
          </Chip>
          {run.harness === 'agy' ? null : <Chip title="Made before evaluations used the Antigravity CLI">Older run</Chip>}
          <Chip tone={phase.tone}>
            {phase.label} · {usd(run.totalCostUsd)}
          </Chip>
        </>
      ) : null}
      <div className="ml-auto flex flex-wrap items-center gap-2 max-sm:ml-0">{children}</div>
    </div>
  );
}
